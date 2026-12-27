/** Parity with the Python and .NET servers: the answer to a body that is not JSON, and names of accounts created straight in the user store. */
import { afterEach, describe, expect, it } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

describe('a body that is not JSON', () => {
    it('is 400 invalid_json with the tasks error shape on a tasks route', async () => {
        const w = await startWorld({ users: { ann: ['tasks:use'] } });
        const res = await w.api('post', '/projects', 'ann').set('Content-Type', 'application/json').send('{nope');
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_json', message: 'the body is not valid JSON' });
    });

    it('leaves the answer of the other routes as it was', async () => {
        const w = await startWorld({ users: { ann: ['tasks:use'] } });
        const res = await (await import('supertest')).default(w.cli.app).post('/api/v1/qcli/sessions').set('Content-Type', 'application/json').send('{nope');
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid JSON body' });
    });
});

describe('accounts created straight in the user store (no user event, a directory cache that is still warm)', () => {
    let clock = 0;
    async function setup(): Promise<TasksWorld> {
        const w = await startWorld({ users: { ann: ['tasks:use'] }, configure: (b) => b.setClock(() => new Date(1_800_000_000_000 + clock)) });
        await makeProject(w, 'ann');
        await w.users!.groupStore.createGroup({ name: 'staff', permissions: ['tasks:use'] });
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'group', subjectId: 'staff', role: 'member' }] }).expect(200);
        await makeTask(w, 'ann', 'RB');
        // warm the cache
        await w.api('get', '/people?project=RB', 'ann').expect(200);
        return w;
    }
    const create = async (w: TasksWorld, name: string) => {
        return w.users!.userStore.createUser({ name, email: `${name}@x.io`, groups: ['staff'] });
    };
    const reads = (w: TasksWorld) => {
        const store = w.users!.userStore;
        const original = store.getUsers.bind(store);
        let n = 0;
        store.getUsers = async () => (n++, original());
        return () => n;
    };

    it('a mention of a name the cache does not know re-reads the directory once', async () => {
        const w = await setup();
        const zed = await create(w, 'zed');
        const res = await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'hi @zed' }).expect(201);
        const unread = await w.tasks.service.myWorkCount({ userId: zed.id, userName: 'zed', can: () => true, permissions: ['tasks:use'] });
        expect(unread.totals.mentioned, JSON.stringify(res.body)).toBe(1);
    });

    it('assigning and naming a member work for a new account, and /people lists it for a search', async () => {
        const w = await setup();
        await create(w, 'yan');
        const put = await w.api('put', '/tasks/RB-1', 'ann', { expectedVersion: 1, assignees: ['yan'] });
        expect(put.status, JSON.stringify(put.body)).toBe(200);
        clock += 10_000;
        await create(w, 'xia');
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'xia', role: 'member' }, { kind: 'group', subjectId: 'staff', role: 'member' }] }).expect(200);
        clock += 10_000;
        await create(w, 'wim');
        const people = await w.api('get', '/people?project=RB&q=wim', 'ann').expect(200);
        expect(people.body.items.map((p: { name: string }) => p.name)).toEqual(['wim']);
    });

    it('a name that is nobody reads the directory once, and the next one within a few seconds not at all', async () => {
        const w = await setup();
        const count = reads(w);
        await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'hi @nobody and @nobody2' }).expect(201);
        expect(count()).toBe(1);
        await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'again @nobody3' }).expect(201);
        expect(count()).toBe(1);
        clock += 10_000;
        await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'later @nobody4' }).expect(201);
        expect(count()).toBe(2);
    });
});
