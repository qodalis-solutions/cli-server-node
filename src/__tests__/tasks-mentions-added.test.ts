/** Mentions are checked when they are added: one already in the text stays valid when that person later loses access. */
import { afterEach, describe, expect, it } from 'vitest';
import { addedMentionNames } from '../../plugins/tasks/model';
import { disposeWorlds, makeProject, makeTask, startWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

describe('addedMentionNames', () => {
    it('lists the names in the new text that were not in the old one, ignoring case', () => {
        expect(addedMentionNames('ask @bob', 'ask @Bob and @ann')).toEqual(['ann']);
        expect(addedMentionNames('', '@a1 @b2')).toEqual(['a1', 'b2']);
        expect(addedMentionNames('@bob', 'nobody')).toEqual([]);
    });
});

describe.each(['memory', 'sql'] as const)('mentions when added (%s)', (store) => {
    const world = () => startWorld({ store, users: { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'] } });

    async function privateProject() {
        const w = await world();
        await makeProject(w, 'ann', { private: true });
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }] }).expect(200);
        return w;
    }
    const leave = (w: Awaited<ReturnType<typeof world>>) => w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }] }).expect(200);

    it('a description that keeps a mention of someone who left can be edited; a new mention of someone outside is still refused', async () => {
        const w = await privateProject();
        const t = await makeTask(w, 'ann', 'RB', { description: 'ask @bob' });
        await leave(w);
        const edit = await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, description: 'ask @bob (left), edited' });
        expect(edit.status).toBe(200);
        const refused = await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: edit.body.version, description: 'ask @bob (left), edited, and @cy' });
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ error: 'invalid_field', field: 'description' });
        const create = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'x', description: 'ping @cy' });
        expect(create.status).toBe(400);
    });

    it('a comment that keeps a mention of someone who left can be edited', async () => {
        const w = await privateProject();
        const t = await makeTask(w, 'ann', 'RB');
        const c = await w.api('post', `/tasks/${t.ref}/comments`, 'ann', { body: 'cc @bob' }).expect(201);
        await leave(w);
        await w.api('put', `/tasks/${t.ref}/comments/${c.body.id}`, 'ann', { body: 'cc @bob, typo fixed' }).expect(200);
        const refused = await w.api('put', `/tasks/${t.ref}/comments/${c.body.id}`, 'ann', { body: 'cc @bob, typo fixed, @cy' });
        expect(refused.status).toBe(400);
    });

    it('a mention that stays in the text does not notify again', async () => {
        const w = await privateProject();
        const t = await makeTask(w, 'ann', 'RB', { description: 'ask @bob' });
        const mine = async () => (await w.api('get', '/my-work', 'bob')).body.totals.mentioned;
        expect(await mine()).toBe(1);
        await w.api('get', `/tasks/${t.ref}`, 'bob').expect(200);
        expect(await mine()).toBe(1);
        await w.api('post', '/my-work/mentions/read', 'bob', { refs: [t.ref] }).expect(200);
        expect(await mine()).toBe(0);
        await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, description: 'ask @bob please' }).expect(200);
        expect(await mine()).toBe(0);
    });
});
