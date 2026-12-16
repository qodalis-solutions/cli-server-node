/**
 * The host's commenter hook: the public comment routes identify the reader only through it (site users who are not CLI users).
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, PUBLIC, STORES, startContent, type Harness } from './content/content-test-helpers';
import { protect } from './command-test-helpers';
import type { ContentCommenter } from '../../plugins/content/index';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

// The test host's sign-in: `x-site-user: id|name`; `boom` throws, nothing is signed out
const hook = (req: { headers: Record<string, unknown> }): ContentCommenter | null => {
    const raw = req.headers['x-site-user'];
    if (typeof raw !== 'string') return null;
    if (raw === 'boom') throw new Error('session store down');
    const [userId, name] = raw.split('|');
    return { userId, name };
};

async function start(kind: (typeof STORES)[number], withHook: boolean, protectServer = false) {
    const h = await startContent(kind, { configure: (b) => { if (withHook) b.commenter(hook as never); } });
    harnesses.push(h);
    let tokens: Record<string, string> = {};
    if (protectServer) {
        const p = await protect(h.cli, { mod: ['comments:moderate', 'content:read', 'content:write', 'content:publish', 'content:admin'], alice: [] });
        disposables.push(() => p.plugin.dispose());
        tokens = p.tokens;
    }
    const admin = (method: 'get' | 'post' | 'put', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        if (tokens.mod) r.set('Authorization', `Bearer ${tokens.mod}`);
        return body ? r.send(body) : r;
    };
    const article = (await admin('post', '/articles', { kind: 'article', title: 'Commented', status: 'published' })).body;
    const as = <T extends request.Test>(r: T, user?: string, token?: string) => {
        if (user) r.set('x-site-user', user);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return r;
    };
    const url = (p: string) => `${PUBLIC}${p}`;
    return {
        h, tokens, article, admin,
        post: (body: object, user?: string, token?: string) => as(request(h.cli.app).post(url(`/articles/${article.slug}/comments`)).send(body), user, token),
        list: (user?: string, token?: string) => as(request(h.cli.app).get(url(`/articles/${article.slug}/comments`)), user, token),
        patch: (id: string, body: object, user?: string, token?: string) => as(request(h.cli.app).patch(url(`/comments/${id}`)).send(body), user, token),
        del: (id: string, user?: string, token?: string) => as(request(h.cli.app).delete(url(`/comments/${id}`)), user, token),
        report: (id: string, body: object, user?: string, token?: string) => as(request(h.cli.app).post(url(`/comments/${id}/report`)).send(body), user, token),
        settings: (s: object) => admin('put', '/settings', s),
    };
}

describe.each(STORES)('commenter hook on %s', (kind) => {
    it('a hook user posts, sees mine, edits and deletes own; another user cannot', async () => {
        const t = await start(kind, true);
        await t.settings({ autoApproveUsers: true });
        const posted = await t.post({ body: 'hello' }, 'u1|Ann  ');
        expect(posted.status, JSON.stringify(posted.body)).toBe(201);
        expect(posted.body.authorName).toBe('Ann');
        expect(posted.body.mine).toBe(true);
        expect(posted.body.status).toBe('approved');

        const mine = await t.list('u1|Ann');
        expect(mine.body.items[0].mine).toBe(true);
        expect(mine.headers['cache-control']).toContain('private');
        const other = await t.list('u2|Bob');
        expect(other.body.items[0].mine).toBe(false);
        expect(other.headers['cache-control']).toContain('private');
        const anon = await t.list();
        expect(anon.body.items[0].mine).toBe(false);
        expect(anon.headers['cache-control']).toContain('public');

        const id = posted.body.id;
        const refused = await t.patch(id, { body: 'hijack' }, 'u2|Bob');
        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe('not_comment_author');
        expect((await t.del(id, 'u2|Bob')).body.code).toBe('not_comment_author');

        const edited = await t.patch(id, { body: 'changed' }, 'u1|Ann');
        expect(edited.status).toBe(200);
        expect(edited.body.body).toBe('changed');
        expect((await t.del(id, 'u1|Ann')).status).toBe(204);
        expect((await t.list('u1|Ann')).body.total).toBe(0);
    });

    it('the name is cut to 80 characters and an empty one is refused', async () => {
        const t = await start(kind, true);
        const long = await t.post({ body: 'hello' }, `u1|${'n'.repeat(120)}`);
        expect(long.status).toBe(201);
        expect(long.body.authorName).toHaveLength(80);
        const empty = await t.post({ body: 'hello' }, 'u1|   ');
        expect(empty.status).toBe(400);
        expect(empty.body.code).toBe('invalid');
    });

    it('reports are de-duplicated per hook user', async () => {
        const t = await start(kind, true);
        await t.settings({ autoApproveUsers: true, reportThreshold: 2 });
        const id = (await t.post({ body: 'questionable' }, 'u1|Ann')).body.id;
        expect((await t.report(id, { reason: 'rude' }, 'u2|Bob')).status).toBe(204);
        expect((await t.report(id, { reason: 'rude again' }, 'u2|Bob')).status).toBe(204);
        // Still approved: one reporter counted once
        expect((await t.list()).body.items.map((c: { id: string }) => c.id)).toContain(id);
        expect((await t.report(id, { reason: 'rude' }, 'u3|Cy')).status).toBe(204);
        expect((await t.list()).body.items.map((c: { id: string }) => c.id)).not.toContain(id);
    });

    it('a null commenter is signed out: guests off answers 401, guests on needs a name', async () => {
        const t = await start(kind, true);
        const res = await t.post({ body: 'hi' });
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('sign_in_required');
        expect((await t.patch('x', { body: 'hi' })).status).toBe(404);
        await t.settings({ allowGuests: true });
        expect((await t.post({ body: 'hi', authorName: 'Guest' })).status).toBe(201);
    });

    it('a throwing hook answers 500, never anonymous access', async () => {
        const t = await start(kind, true);
        await t.settings({ allowGuests: true });
        for (const res of [await t.post({ body: 'hi', authorName: 'G' }, 'boom'), await t.list('boom')]) {
            expect(res.status).toBe(500);
            expect(res.body.code).toBe('internal_error');
        }
    });

    it('a CLI principal is ignored when the hook is set', async () => {
        const t = await start(kind, true, true);
        const res = await t.post({ body: 'hi' }, undefined, t.tokens.alice);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('sign_in_required');
        // A moderator token does not make a hook user a moderator either
        await t.settings({ autoApproveUsers: false });
        const pending = await t.post({ body: 'hi' }, 'u1|Ann', t.tokens.mod);
        expect(pending.body.status).toBe('pending');
        expect(pending.body.mine).toBe(true);
    });

    it('without the hook the CLI principal is used as before', async () => {
        const t = await start(kind, false, true);
        const res = await t.post({ body: 'hi' }, 'u1|Ann', t.tokens.alice);
        expect(res.status).toBe(201);
        expect(res.body.authorName).toBe('alice');
        expect(res.body.mine).toBe(true);
        expect((await t.post({ body: 'hi' }, 'u1|Ann')).status).toBe(401);
    });
});
