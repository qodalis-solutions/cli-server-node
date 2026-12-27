/** Bulk applies each item to the task as it is now: one conflict is absorbed, two in a row give that item `conflict`, a throwing item is `internal` and the rest go on. */
import { afterEach, describe, expect, it } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

type Store = { updateTask: (id: string, change: unknown) => Promise<unknown> };
const storeOf = (w: TasksWorld): Store => (w.tasks.service as unknown as { store: Store }).store;

/** Runs `before` in front of the n-th write of the given task (a concurrent writer between the read and the write of the bulk). */
function intercept(w: TasksWorld, onWrite: (id: string, call: number, original: Store['updateTask']) => Promise<unknown> | undefined) {
    const store = storeOf(w);
    const original = store.updateTask.bind(store);
    const calls = new Map<string, number>();
    store.updateTask = async (id, change) => {
        const n = (calls.get(id) ?? 0) + 1;
        calls.set(id, n);
        return (await onWrite(id, n, original)) ?? original(id, change);
    };
    return calls;
}

describe.each(['memory', 'sql'] as const)('bulk applies to the current version (%s)', (kind) => {
    async function setup() {
        const w = await startWorld({ store: kind, users: { ann: ['tasks:use'], bob: ['tasks:use'] } });
        await makeProject(w, 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }] });
        const a = await makeTask(w, 'ann', 'RB', { title: 'a' });
        const b = await makeTask(w, 'ann', 'RB', { title: 'b' });
        const c = await makeTask(w, 'ann', 'RB', { title: 'c' });
        return { w, a, b, c };
    }
    const bell = (w: TasksWorld) => w.cli.notifications.list({ userId: w.ids.bob, can: () => true }).items.filter((n) => n.kind.startsWith('tasks.'));
    /** A write by someone else that bumps the version of `ref` (a title change through the API). */
    const bump = (w: TasksWorld, ref: string) => w.api('put', `/tasks/${ref}`, 'ann', { title: `changed ${Math.random()}`, expectedVersion: undefined });

    it('a write between the read and the write of one item is absorbed: the item is applied to the new version', async () => {
        const { w, a, b } = await setup();
        let bumped = false;
        const calls = intercept(w, async (id, n, original) => {
            if (n === 1 && id === a.id && !bumped) {
                bumped = true;
                // someone else writes first (through the real store, so the version moves)
                await original(id, { projectId: a.projectId, set: { title: 'someone else' }, activity: [], watchers: [], mentions: [], now: new Date().toISOString() });
            }
            return undefined;
        });
        const res = await w.api('post', '/tasks/bulk', 'ann', { refs: [a.ref, b.ref], set: { priority: 'high' } }).expect(200);
        expect(res.body.results.map((r: any) => ({ ref: r.ref, ok: r.ok }))).toEqual([{ ref: a.ref, ok: true }, { ref: b.ref, ok: true }]);
        expect(res.body.results[0].task).toMatchObject({ priority: 'high', title: 'someone else' });
        expect(calls.get(a.id)).toBe(2);
        expect(res.body).toMatchObject({ succeeded: 2, failed: 0 });
        void bump;
    });

    it('two conflicts in a row give that item conflict and no other', async () => {
        const { w, a, b } = await setup();
        intercept(w, async (id, _n, original) => {
            if (id === a.id) await original(id, { projectId: a.projectId, set: { title: `racer ${Math.random()}` }, activity: [], watchers: [], mentions: [], now: new Date().toISOString() });
            return undefined;
        });
        const res = await w.api('post', '/tasks/bulk', 'ann', { refs: [a.ref, b.ref], set: { priority: 'high' } }).expect(200);
        expect(res.body.results[0]).toMatchObject({ ref: a.ref, ok: false, error: 'conflict' });
        expect(res.body.results[1]).toMatchObject({ ref: b.ref, ok: true });
        expect(res.body).toMatchObject({ succeeded: 1, failed: 1 });
    });

    it('a throwing item is internal and the others continue; the digest is sent once, after the loop', async () => {
        const { w, a, b, c } = await setup();
        const warned: string[] = [];
        const logger = (w.tasks.service as unknown as { options: { logger?: { warn: (m: string) => void; error?: (m: string) => void } } }).options.logger;
        const store = storeOf(w);
        const original = store.updateTask.bind(store);
        store.updateTask = async (id, change) => {
            if (id === b.id) throw new Error('the database went away');
            return original(id, change);
        };
        if (logger) {
            logger.warn = (m) => void warned.push(m);
            logger.error = (m) => void warned.push(m);
        }
        const res = await w.api('post', '/tasks/bulk', 'ann', { refs: [a.ref, b.ref, c.ref], set: { addAssignees: ['bob'] } }).expect(200);
        expect(res.body.results.map((r: any) => [r.ref, r.ok, r.error])).toEqual([[a.ref, true, undefined], [b.ref, false, 'internal'], [c.ref, true, undefined]]);
        expect(res.body.results[1]).not.toHaveProperty('stack');
        expect(JSON.stringify(res.body.results[1])).not.toContain('database went away');
        expect(res.body).toMatchObject({ succeeded: 2, failed: 1 });
        await w.tasks.service.whenNotified();
        const told = bell(w);
        expect(told).toHaveLength(1);
        expect(JSON.stringify(told[0])).toContain(a.ref);
        expect(JSON.stringify(told[0])).toContain(c.ref);
        if (logger) expect(warned.join('\n')).toContain('database went away');
    });
});
