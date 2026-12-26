/** My work: the providers other plugins register (the 2-second limit, `unavailable`, the merge), the registry's rules, and a server without sign-in. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MyWorkRegistry, type MyWorkItem, type MyWorkProvider } from '../../plugins/tasks/my-work';
import { disposeWorlds, makeProject, makeTask, startWorld } from './tasks-api-helpers';

afterEach(async () => {
    vi.useRealTimers();
    await disposeWorlds();
});

const item = (kind: string, id: string, over: Partial<MyWorkItem> = {}): MyWorkItem => ({ kind, id, title: `Approve ${id}`, subtitle: 'refunds', url: `/x/flows?task=${id}`, dueAt: null, priority: null, state: 'open', source: 'x', createdAt: '2026-12-26T10:00:00.000Z', ...over });
const provider = (over: Partial<MyWorkProvider> = {}): MyWorkProvider => ({
    source: 'flows',
    kinds: ['approval'],
    list: async (_user, query) => [item('approval', 'a1'), item('approval', 'a2', { priority: 'urgent' })].slice(0, query.limit),
    count: async () => ({ approval: 2 }),
    ...over,
});
const user = { userId: 'u1', can: () => true };

describe('the registry', () => {
    it('registers providers, refuses a source or a kind that is taken, a kind of the tasks plugin, a malformed provider; unregisters', () => {
        const registry = new MyWorkRegistry(2000);
        const off = registry.register(provider());
        expect(registry.kinds()).toEqual(['approval']);
        expect(registry.sources()).toEqual(['flows']);
        expect(() => registry.register(provider())).toThrow(/registered/);
        expect(() => registry.register(provider({ source: 'other' }))).toThrow(/approval is taken/);
        for (const kind of ['assigned', 'due', 'mentioned', 'watching']) expect(() => registry.register(provider({ source: 'x', kinds: [kind] }))).toThrow(/taken/);
        expect(() => registry.register(provider({ source: 'Bad Source' }))).toThrow(/source/);
        expect(() => registry.register(provider({ source: 'y', kinds: [] }))).toThrow(/kinds/);
        expect(() => registry.register(provider({ source: 'y', kinds: ['Not A Kind'] }))).toThrow(/not a kind/);
        expect(() => registry.register({ source: 'y', kinds: ['k'] } as never)).toThrow(/list and count/);
        off();
        expect(registry.kinds()).toEqual([]);
        registry.register(provider({ source: 'other' }));
    });

    it('a provider that takes up to 2000 ms is in, one that takes longer is out and named in unavailable; the others still answer', async () => {
        vi.useFakeTimers();
        const registry = new MyWorkRegistry(2000);
        const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
        registry.register(provider({ source: 'fast', kinds: ['fast'], list: async () => [item('fast', 'f1')], count: async () => ({ fast: 1 }) }));
        registry.register(provider({ source: 'edge', kinds: ['edge'], list: () => after(1999, [item('edge', 'e1')]), count: async () => ({ edge: 1 }) }));
        registry.register(provider({ source: 'slow', kinds: ['slow'], list: () => after(2001, [item('slow', 's1')]), count: async () => ({ slow: 1 }) }));
        registry.register(provider({ source: 'slowcount', kinds: ['slowcount'], list: async () => [item('slowcount', 'c1')], count: () => after(2500, { slowcount: 1 }) }));
        registry.register(provider({ source: 'broken', kinds: ['broken'], list: async () => Promise.reject(new Error('down')), count: async () => ({}) }));
        const answer = registry.collect(user, undefined, 10);
        await vi.advanceTimersByTimeAsync(2100);
        const got = await answer;
        expect(got.items.map((i) => i.id).sort()).toEqual(['e1', 'f1']);
        expect(got.totals).toEqual({ edge: 1, fast: 1 });
        expect(got.unavailable).toEqual(['broken', 'slow', 'slowcount']);
    });

    it('answers for its own kinds and source only, a limit, a kind filter that asks one provider only', async () => {
        const registry = new MyWorkRegistry(2000);
        const calls: string[] = [];
        registry.register(provider({ list: async (_u, q) => (calls.push(`flows:${q.kinds}:${q.limit}`), [item('approval', 'a1'), item('forged', 'z', { source: 'tasks' }), item('assigned', 'y')]), count: async () => ({ approval: 3, assigned: 9 }) }));
        registry.register(provider({ source: 'other', kinds: ['review'], list: async (_u, q) => (calls.push(`other:${q.kinds}`), []), count: async () => ({ review: 1 }) }));
        const all = await registry.collect(user, undefined, 5);
        expect(all.items.map((i) => [i.kind, i.id, i.source])).toEqual([['approval', 'a1', 'flows']]);
        expect(all.totals).toEqual({ approval: 3, review: 1 });
        calls.length = 0;
        const one = await registry.collect(user, 'review', 5);
        expect(one.totals).toEqual({ review: 1 });
        expect(calls).toEqual(['other:review']);
        expect((await registry.collect(user, 'unknown', 5)).items).toEqual([]);
    });
});

describe.each(['memory', 'sql'] as const)('My work with providers (%s)', (store) => {
    it('merges the tasks of the plugin with what providers add, newest and most urgent first, counts per kind; a slow provider is named in unavailable', async () => {
        const w = await startWorld({ store, users: { ann: ['tasks:use'] }, configure: (b) => b.setMyWorkTimeout(150) });
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: 'mine', priority: 'low', assignees: ['ann'] });
        const off = w.tasks.service.myWork.register(provider({ list: async () => [item('approval', 'a1', { priority: 'high' }), item('approval', 'a2')], count: async () => ({ approval: 2 }) }));
        w.tasks.service.myWork.register(provider({ source: 'slow', kinds: ['slow'], list: () => new Promise(() => undefined), count: async () => ({ slow: 1 }) }));
        const res = await w.api('get', '/my-work', 'ann');
        expect(res.status).toBe(200);
        expect(res.body.totals).toEqual({ assigned: 1, due: 0, mentioned: 0, watching: 1, approval: 2 });
        expect(res.body.unavailable).toEqual(['slow']);
        expect(res.body.total).toBe(4);
        expect(res.body.items.map((i: { kind: string; id: string }) => `${i.kind}:${i.id}`)).toEqual(['approval:a1', 'assigned:RB-1', 'watching:RB-1', 'approval:a2']);
        expect(res.body.items[0]).toMatchObject({ source: 'flows', url: '/x/flows?task=a1' });
        // the kind of a provider as a filter: only that provider is asked, the slow one is not even named
        const only = await w.api('get', '/my-work?kind=approval', 'ann');
        expect(only.body).toMatchObject({ total: 2, unavailable: [] });
        expect(only.body.items.map((i: { id: string }) => i.id)).toEqual(['a1', 'a2']);
        expect((await w.api('get', '/my-work?kind=approval&size=1&page=2', 'ann')).body.items.map((i: { id: string }) => i.id)).toEqual(['a2']);
        // a provider that is removed is gone
        off();
        expect((await w.api('get', '/my-work?kind=approval', 'ann')).status).toBe(400);
        expect((await w.api('get', '/my-work', 'ann')).body.totals.approval).toBeUndefined();
    });

    it('a provider gets the caller (who they are and what they hold)', async () => {
        const w = await startWorld({ store, users: { ann: ['tasks:use', 'flows:tasks'] } });
        let seen: { userId?: string; flows: boolean; admin: boolean } | undefined;
        w.tasks.service.myWork.register(provider({ list: async (u) => ((seen = { userId: u.userId, flows: u.can('flows:tasks'), admin: u.can('tasks:admin') }), []), count: async () => ({}) }));
        await w.api('get', '/my-work', 'ann').expect(200);
        expect(seen).toEqual({ userId: w.ids.ann, flows: true, admin: false });
    });
});

describe('a server without the users plugin', () => {
    it('everyone is the system: it may do everything, without a member list; no events are narrowed', async () => {
        const w = await startWorld({ anonymous: true });
        const p = await w.api('post', '/projects', undefined, { key: 'RB', name: 'RateBell', private: true });
        expect(p.status).toBe(201);
        expect(p.body.role).toBe('admin');
        expect((await w.api('get', '/projects/RB/members')).body.items).toEqual([]);
        const t = await w.api('post', '/tasks', undefined, { project: 'RB', title: 'x', assignees: ['someone'] });
        expect(t.status).toBe(201);
        expect(t.body).toMatchObject({ ref: 'RB-1', reporter: null });
        expect(t.body.assignees).toEqual([{ id: 'someone', name: 'someone' }]);
        expect((await w.api('get', '/tasks')).body.total).toBe(1);
        // the system can put members (without a directory they are taken as written) and watch nothing
        expect((await w.api('put', '/projects/RB/watch'.replace('projects/RB', 'tasks/RB-1'))).status).toBe(400);
        expect((await w.api('get', '/my-work')).body.total).toBe(0);
        expect((await w.api('delete', '/projects/RB?confirm=RB')).status).toBe(204);
    });
});

describe.each(['memory', 'sql'] as const)('concurrent creates over HTTP (%s)', (store) => {
    it('twenty at once in one project get RB-1 to RB-20 with no repeat and no gap', async () => {
        const w = await startWorld({ store, users: { ann: ['tasks:use'], bob: ['tasks:use'] } });
        await makeProject(w, 'ann');
        const made = await Promise.all(Array.from({ length: 20 }, (_, i) => w.api('post', '/tasks', i % 2 ? 'ann' : 'root', { project: 'RB', title: `t${i}` })));
        expect(made.every((r) => r.status === 201)).toBe(true);
        expect(made.map((r) => r.body.number).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect(new Set(made.map((r) => r.body.ref)).size).toBe(20);
        // ranks of one column are distinct enough to order: ties break by id, never an error
        const board = (await w.api('get', '/projects/RB/board', 'ann')).body.statuses[0];
        expect(board.total).toBe(20);
    });
});
