/** The user directory goes through the server cache: a bulk of 200 tasks and a list page read it once, and a user or group event drops it. */
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

function countReads(w: TasksWorld): { reads: () => number } {
    const store = w.users!.userStore;
    const original = store.getUsers.bind(store);
    let n = 0;
    store.getUsers = async (...args: Parameters<typeof original>) => {
        n++;
        return original(...args);
    };
    return { reads: () => n };
}

describe.each(['memory', 'sql'] as const)('the user directory is cached (%s)', (kind) => {
    async function setup() {
        const w = await startWorld({ store: kind, users: { ann: ['tasks:use'], bob: ['tasks:use'] } });
        await makeProject(w, 'ann');
        // 200 tasks written straight into the store: the point is how many times the directory is read afterwards
        const refs: string[] = [];
        for (let i = 0; i < 200; i++) refs.push((await makeTask(w, 'ann', 'RB', { title: `task ${i}`, assignees: ['bob'] })).ref);
        return { w, refs };
    }

    it('a bulk of 200 tasks reads the directory at most once', async () => {
        const { w, refs } = await setup();
        const count = countReads(w);
        const res = await w.api('post', '/tasks/bulk', 'ann', { refs, set: { priority: 'high', addAssignees: ['ann'] } }).expect(200);
        expect(res.body.succeeded).toBe(200);
        expect(count.reads()).toBeLessThanOrEqual(1);
    }, 60_000);

    it('a list page of 50 tasks reads the directory at most once, and the next request none', async () => {
        const { w } = await setup();
        const count = countReads(w);
        const page = await w.api('get', '/tasks?project=RB&size=50', 'ann').expect(200);
        expect(page.body.items).toHaveLength(50);
        expect(count.reads()).toBeLessThanOrEqual(1);
        const before = count.reads();
        await w.api('get', '/tasks?project=RB&size=50&page=2', 'ann').expect(200);
        expect(count.reads()).toBe(before);
    }, 60_000);

    it('a user created or a group changed drops it, so the next request reads it again', async () => {
        const { w } = await setup();
        const count = countReads(w);
        await w.api('get', '/tasks/RB-1', 'ann').expect(200);
        const warm = count.reads();
        await w.api('get', '/tasks/RB-2', 'ann').expect(200);
        expect(count.reads()).toBe(warm);
        const V1 = '/api/v1/qcli';
        await request(w.cli.app).post(`${V1}/users`).set('Authorization', `Bearer ${w.tokens.root}`).send({ name: 'zed', email: 'zed@x.io', password: 'zedpass', groups: [] }).expect(201);
        await vi.waitFor(async () => {
            const at = count.reads();
            await w.api('get', '/tasks/RB-1', 'ann').expect(200);
            expect(count.reads()).toBeGreaterThan(at);
        });
        const settled = count.reads();
        await w.api('get', '/tasks/RB-1', 'ann').expect(200);
        expect(count.reads()).toBe(settled);
        await request(w.cli.app).put(`${V1}/groups/bobs`).set('Authorization', `Bearer ${w.tokens.root}`).send({ permissions: ['tasks:use'], description: 'changed' }).expect(200);
        await vi.waitFor(async () => {
            const at = count.reads();
            await w.api('get', '/tasks/RB-1', 'ann').expect(200);
            expect(count.reads()).toBeGreaterThan(at);
        });
    }, 60_000);
});
