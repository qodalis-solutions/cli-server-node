/**
 * The host's authorAvatars hook: comments carry the author's picture, resolved once per list.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, PUBLIC, STORES, startContent, type Harness } from './content/content-test-helpers';
import type { ContentCommenter } from '../../plugins/content/index';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const commenter = (req: { headers: Record<string, unknown> }): ContentCommenter | null => {
    const raw = req.headers['x-site-user'];
    if (typeof raw !== 'string') return null;
    const [userId, name] = raw.split('|');
    return { userId, name };
};

async function start(kind: (typeof STORES)[number], avatars?: (ids: string[]) => unknown) {
    const calls: string[][] = [];
    const h = await startContent(kind, {
        configure: (b) => {
            b.commenter(commenter as never);
            if (avatars) b.authorAvatars(((ids: string[]) => { calls.push([...ids]); return avatars(ids); }) as never);
        },
    });
    harnesses.push(h);
    await request(h.cli.app).put(`${ADMIN}/settings`).send({ autoApproveUsers: true, allowGuests: true });
    const article = (await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'Pics', status: 'published' })).body;
    const post = (body: object, user?: string) => {
        const r = request(h.cli.app).post(`${PUBLIC}/articles/${article.slug}/comments`).send(body);
        return user ? r.set('x-site-user', user) : r;
    };
    const list = () => request(h.cli.app).get(`${PUBLIC}/articles/${article.slug}/comments`);
    const adminList = () => request(h.cli.app).get(`${ADMIN}/comments`);
    return { h, calls, post, list, adminList, article };
}

describe.each(STORES)('authorAvatars hook on %s', (kind) => {
    it('puts the URLs on the public list, the admin list and a posted comment; guests get null; one call per list', async () => {
        const t = await start(kind, () => new Map([['u1', '/avatars/u1.png'], ['u2', null]]));
        const posted = await t.post({ body: 'one' }, 'u1|Ann');
        expect(posted.status, JSON.stringify(posted.body)).toBe(201);
        expect(posted.body.authorAvatarUrl).toBe('/avatars/u1.png');
        await t.post({ body: 'two' }, 'u1|Ann');
        await t.post({ body: 'three' }, 'u2|Bob');
        const guest = await t.post({ body: 'four', authorName: 'Gus' });
        expect(guest.status, JSON.stringify(guest.body)).toBe(201);
        expect(guest.body.authorAvatarUrl).toBeNull();

        t.calls.length = 0;
        const list = await t.list();
        const by = (name: string) => list.body.items.filter((c: { authorName: string }) => c.authorName === name);
        expect(by('Ann').map((c: { authorAvatarUrl: string }) => c.authorAvatarUrl)).toEqual(['/avatars/u1.png', '/avatars/u1.png']);
        expect(by('Bob')[0].authorAvatarUrl).toBeNull();
        expect(t.calls).toHaveLength(1);
        expect([...t.calls[0]].sort()).toEqual(['u1', 'u2']);

        t.calls.length = 0;
        const admin = await t.adminList();
        const ann = admin.body.items.find((c: { authorName: string }) => c.authorName === 'Ann');
        expect(ann.authorAvatarUrl).toBe('/avatars/u1.png');
        expect(admin.body.items.find((c: { authorName: string }) => c.authorName === 'Gus').authorAvatarUrl).toBeNull();
        expect(t.calls).toHaveLength(1);
    });

    it('is not called when the page has no author ids', async () => {
        const t = await start(kind, () => ({}));
        await t.post({ body: 'guest only', authorName: 'Gus' }); // a guest's comment waits for moderation: the public page is empty
        t.calls.length = 0;
        const list = await t.list();
        expect(list.status).toBe(200);
        expect(list.body.items).toHaveLength(0);
        const admin = await t.adminList();
        expect(admin.body.items[0].authorAvatarUrl).toBeNull();
        expect(t.calls).toHaveLength(0);
    });

    it('a throwing hook answers 200 with null pictures', async () => {
        const t = await start(kind, () => { throw new Error('avatar service down'); });
        const posted = await t.post({ body: 'hi' }, 'u1|Ann');
        expect(posted.status).toBe(201);
        expect(posted.body.authorAvatarUrl).toBeNull();
        const list = await t.list();
        expect(list.status).toBe(200);
        expect(list.body.items[0].authorAvatarUrl).toBeNull();
        expect((await t.adminList()).status).toBe(200);
    });

    it('without a hook the answers carry null', async () => {
        const t = await start(kind);
        await t.post({ body: 'hi' }, 'u1|Ann');
        expect((await t.list()).body.items[0].authorAvatarUrl).toBeNull();
        expect((await t.adminList()).body.items[0].authorAvatarUrl).toBeNull();
    });
});
