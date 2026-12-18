/**
 * Comments of the content plugin on both stores: who may comment, approval rules (moderator, setting, word filter,
 * links, honeypot), the guest rate limit, the edit window, reports, one level of replies, counts, moderation, notifications.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, PUBLIC, STORES, startContent, type Harness } from './content/content-test-helpers';
import { protect } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(kind: (typeof STORES)[number], withUsers = false) {
    const h = await startContent(kind);
    harnesses.push(h);
    const admin = (method: 'get' | 'post' | 'put', path: string, body?: object, token?: string) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return body ? r.send(body) : r;
    };
    const article = (await admin('post', '/articles', { kind: 'article', title: 'Commented', status: 'published' })).body;
    let tokens: Record<string, string> = {};
    if (withUsers) {
        const p = await protect(h.cli, { mod: ['comments:moderate', 'content:read', 'content:write', 'content:publish', 'content:admin'], alice: [], bob: [] });
        disposables.push(() => p.plugin.dispose());
        tokens = p.tokens;
    }
    const post = (body: object, token?: string, slug = article.slug) => {
        const r = request(h.cli.app).post(`${PUBLIC}/articles/${slug}/comments`);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return r.send(body);
    };
    const list = async (slug = article.slug, token?: string) => {
        const r = request(h.cli.app).get(`${PUBLIC}/articles/${slug}/comments`);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return (await r).body;
    };
    const count = async () => (await admin('get', `/articles/${article.id}`, undefined, tokens.mod)).body.commentCount;
    const setSettings = (s: object) => admin('put', '/settings', s, tokens.mod);
    return { h, admin, article, tokens, post, list, count, setSettings };
}

describe.each(STORES)('comments on %s', (kind) => {
    it('on an open server only guests exist: refused until allowGuests; a guest needs a name and a valid email', async () => {
        const { post, setSettings, list } = await start(kind);
        expect((await post({ body: 'hello' })).status).toBe(401);
        await setSettings({ allowGuests: true });
        expect((await post({ body: 'hello' })).body.field).toBe('authorName');
        expect((await post({ body: 'hello', authorName: 'Ann', authorEmail: 'nope' })).body.field).toBe('authorEmail');
        expect((await post({ body: '   ', authorName: 'Ann' })).body.field).toBe('body');
        expect((await post({ body: 'x'.repeat(5001), authorName: 'Ann' })).body.field).toBe('body');
        const ok = await post({ body: 'Nice <b>post</b>', authorName: 'Ann', authorEmail: 'ann@example.org' });
        expect(ok.status).toBe(201);
        expect(ok.body).toMatchObject({ authorName: 'Ann', body: 'Nice <b>post</b>', status: 'pending', parentId: null, editedAt: null });
        expect(Object.keys(ok.body).sort()).toEqual(['authorAvatarUrl', 'authorName', 'body', 'createdAt', 'editableUntil', 'editedAt', 'id', 'mine', 'parentId', 'status']);
        // pending comments are not listed
        expect((await list()).items).toEqual([]);
    });

    it('moderators and (with the setting) users are approved, guests never; the count follows approved comments', async () => {
        const { h, article, post, list, count, tokens, setSettings, admin } = await start(kind, true);
        const mod = await post({ body: 'from a moderator' }, tokens.mod);
        expect(mod.body).toMatchObject({ status: 'approved', authorName: 'mod' });
        const alice = await post({ body: 'from alice' }, tokens.alice);
        expect(alice.body.status).toBe('pending');
        expect(await count()).toBe(1);
        await setSettings({ autoApproveUsers: true });
        expect((await post({ body: 'alice again' }, tokens.alice)).body.status).toBe('approved');
        expect(await count()).toBe(2);
        // a known reader (the service is given the caller) sees their own pending comment, marked; everyone else only approved ones
        const aliceCaller = { name: 'alice', userId: (await h.plugin.store.listComments({ status: 'pending', skip: 0, take: 5 })).items[0].authorUserId!, signedIn: true, can: () => false };
        const own = await h.plugin.service.publicComments(article.slug, {}, aliceCaller);
        expect(own.items.map((c: any) => [c.body, c.status])).toEqual([['from a moderator', 'approved'], ['from alice', 'pending'], ['alice again', 'approved']]);
        expect((await list(undefined, tokens.bob)).items.map((c: any) => c.body)).toEqual(['from a moderator', 'alice again']);
        expect((await list()).items).toHaveLength(2);
        expect((await list()).total).toBe(2);
        // the admin list shows the queue
        const queue = (await admin('get', '/comments?status=pending', undefined, tokens.mod)).body;
        expect(queue.total).toBe(1);
        expect(queue.items[0]).toMatchObject({ body: 'from alice', articleTitle: 'Commented', authorName: 'alice', reportCount: 0, reports: [] });
        expect(queue.items[0].ip).toBeUndefined();
    });

    it('a word from the filter or too many links hold a comment even for a moderator', async () => {
        const { post, tokens, setSettings } = await start(kind, true);
        await setSettings({ wordFilter: ['Casino'], maxLinks: 1 });
        expect((await post({ body: 'best CASINO here' }, tokens.mod)).body.status).toBe('pending');
        expect((await post({ body: 'see https://a.example and www.b.example' }, tokens.mod)).body.status).toBe('pending');
        expect((await post({ body: 'see https://a.example only' }, tokens.mod)).body.status).toBe('approved');
    });

    it('a filled honeypot answers 201 but stores spam (and shows pending to the bot)', async () => {
        const { post, admin, setSettings, count } = await start(kind);
        await setSettings({ allowGuests: true });
        const bot = await post({ body: 'buy now', authorName: 'bot', website: 'http://spam.example' });
        expect([bot.status, bot.body.status]).toEqual([201, 'pending']);
        const spam = (await admin('get', '/comments?status=spam')).body;
        expect(spam.total).toBe(1);
        expect(await count()).toBe(0);
    });

    it('guests are limited per hour and address: 429 beyond the limit, free again after an hour', async () => {
        const { post, h, setSettings } = await start(kind);
        await setSettings({ allowGuests: true, guestRateLimitPerHour: 2 });
        expect((await post({ body: 'one', authorName: 'g' })).status).toBe(201);
        expect((await post({ body: 'two', authorName: 'g' })).status).toBe(201);
        expect((await post({ body: 'three', authorName: 'g' })).status).toBe(429);
        h.clock.now = new Date(h.clock.now.getTime() + 61 * 60_000);
        expect((await post({ body: 'four', authorName: 'g' })).status).toBe(201);
    });

    it('replies go one level deep, to an approved top-level comment of the same article', async () => {
        const { post, tokens, h, admin } = await start(kind, true);
        const other = (await admin('post', '/articles', { kind: 'article', title: 'Other', status: 'published' }, tokens.mod)).body;
        const top = (await post({ body: 'top' }, tokens.mod)).body;
        const reply = await post({ body: 'reply', parentId: top.id }, tokens.mod);
        expect(reply.body.parentId).toBe(top.id);
        expect((await post({ body: 'deeper', parentId: reply.body.id }, tokens.mod)).body.field).toBe('parentId');
        expect((await post({ body: 'wrong article', parentId: top.id }, tokens.mod, other.slug)).body.field).toBe('parentId');
        expect((await post({ body: 'ghost', parentId: 'nope' }, tokens.mod)).body.field).toBe('parentId');
        const pending = (await post({ body: 'pending top' }, tokens.alice)).body;
        expect((await post({ body: 'reply to pending', parentId: pending.id }, tokens.mod)).body.field).toBe('parentId');
        void h;
    });

    it('the author edits and deletes within the edit window only; deleting keeps the row and updates the count', async () => {
        const { post, tokens, h, count, admin, list } = await start(kind, true);
        const mine = (await post({ body: 'first' }, tokens.mod)).body;
        const patch = (id: string, body: object, token?: string) => {
            const r = request(h.cli.app).patch(`${PUBLIC}/comments/${id}`);
            if (token) r.set('Authorization', `Bearer ${token}`);
            return r.send(body);
        };
        const edited = await patch(mine.id, { body: 'edited' }, tokens.mod);
        expect(edited.body).toMatchObject({ body: 'edited', status: 'approved' });
        expect(edited.body.editedAt).toBe(h.clock.now.toISOString());
        expect((await patch(mine.id, { body: 'hijack' }, tokens.bob)).status).toBe(403);
        expect((await patch(mine.id, { body: 'anon' })).status).toBe(401);
        // an edit that breaks the filter sends it back to moderation
        await admin('put', '/settings', { wordFilter: ['bad'] }, tokens.mod);
        expect((await patch(mine.id, { body: 'a bad edit' }, tokens.mod)).body.status).toBe('pending');
        expect(await count()).toBe(0);
        await admin('post', '/comments/bulk', { ids: [mine.id], action: 'approve' }, tokens.mod);
        expect(await count()).toBe(1);
        const del = (token?: string) => {
            const r = request(h.cli.app).delete(`${PUBLIC}/comments/${mine.id}`);
            if (token) r.set('Authorization', `Bearer ${token}`);
            return r;
        };
        h.clock.now = new Date(h.clock.now.getTime() + 16 * 60_000);
        expect((await patch(mine.id, { body: 'late' }, tokens.mod)).status).toBe(403);
        expect((await del(tokens.mod)).status).toBe(403);
        h.clock.now = new Date(h.clock.now.getTime() - 10 * 60_000);
        expect((await del(tokens.bob)).status).toBe(403);
        expect((await del(tokens.mod)).status).toBe(204);
        expect(await count()).toBe(0);
        expect((await list()).items).toEqual([]);
        const gone = (await admin('get', '/comments?status=deleted', undefined, tokens.mod)).body;
        expect(gone.items.map((c: any) => c.body)).toEqual(['a bad edit']);
        expect((await del(tokens.mod)).status).toBe(404);
    });

    it('reports: three send an approved comment back to moderation; the admin list shows the reasons', async () => {
        const { post, tokens, h, count, admin, list } = await start(kind, true);
        const c = (await post({ body: 'controversial' }, tokens.mod)).body;
        const report = (reason: unknown, token?: string) => {
            const r = request(h.cli.app).post(`${PUBLIC}/comments/${c.id}/report`);
            if (token) r.set('Authorization', `Bearer ${token}`);
            return r.send({ reason });
        };
        expect((await report('', tokens.bob)).body.field).toBe('reason');
        expect((await report('rude', tokens.bob)).status).toBe(204);
        expect((await report('spam?', tokens.alice)).status).toBe(204);
        expect(await count()).toBe(1);
        expect((await list()).items).toHaveLength(1);
        // the same reporter again changes nothing
        expect((await report('again', tokens.bob)).status).toBe(204);
        expect(await count()).toBe(1);
        expect((await report('third reporter', tokens.mod)).status).toBe(204);
        expect(await count()).toBe(0);
        expect((await list()).items).toEqual([]);
        const queue = (await admin('get', '/comments?status=pending', undefined, tokens.mod)).body.items[0];
        expect(queue).toMatchObject({ id: c.id, reportCount: 3 });
        expect(queue.reports.map((r: any) => r.reason)).toEqual(['rude', 'spam?', 'third reporter']);
        // a pending comment cannot be reported (nobody sees it)
        expect((await report('late', tokens.bob)).status).toBe(404);
        expect((await request(h.cli.app).post(`${PUBLIC}/comments/missing/report`).set('Authorization', `Bearer ${tokens.bob}`).send({ reason: 'x' })).status).toBe(404);
    });

    it('closed comments refuse new ones (403) but still list; hidden comments are 404 everywhere', async () => {
        const { post, list, tokens, admin, article, h } = await start(kind, true);
        await post({ body: 'before' }, tokens.mod);
        await admin('put', `/articles/${article.id}`, { commentsMode: 'closed' }, tokens.mod);
        expect((await post({ body: 'after' }, tokens.mod)).status).toBe(403);
        expect((await list()).items).toHaveLength(1);
        await admin('put', `/articles/${article.id}`, { commentsMode: 'hidden' }, tokens.mod);
        expect((await post({ body: 'after' }, tokens.mod)).status).toBe(404);
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/${article.slug}/comments`)).status).toBe(404);
        // the article itself says so for the client
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/${article.slug}`)).body.commentsMode).toBe('hidden');
    });

    it('moderation: approve, spam, delete and pending in bulk keep the counts, audit and resolve notifications', async () => {
        const { post, tokens, h, count, admin } = await start(kind, true);
        const ids: string[] = [];
        for (const n of ['a', 'b', 'c']) ids.push((await post({ body: n }, tokens.alice)).body.id);
        // each pending comment notified the moderators
        expect(h.notes.notify).toHaveLength(3);
        expect(h.notes.notify[0]).toMatchObject({ kind: 'content.comment.pending', severity: 'info', requiredPermission: 'comments:moderate', key: `content.comment.pending:${ids[0]}` });
        expect(await count()).toBe(0);
        const bulk = (action: string, which: string[]) => admin('post', '/comments/bulk', { ids: which, action }, tokens.mod);
        expect((await bulk('approve', ids)).body).toEqual({ updated: 3 });
        expect(await count()).toBe(3);
        expect([...h.notes.resolve].sort()).toEqual(ids.map((id) => `content.comment.pending:${id}`).sort());
        expect((await bulk('approve', ids)).body).toEqual({ updated: 0 });
        expect((await bulk('spam', [ids[0]])).body).toEqual({ updated: 1 });
        expect((await bulk('delete', [ids[1]])).body).toEqual({ updated: 1 });
        expect(await count()).toBe(1);
        expect((await bulk('pending', [ids[0], ids[1]])).body).toEqual({ updated: 2 });
        expect((await admin('get', '/stats', undefined, tokens.mod)).body.pendingComments).toBe(2);
        expect((await bulk('nope', ids)).body.field).toBe('action');
        expect(h.audit.filter((e) => e.event.startsWith('content.comment.')).map((e) => e.event)).toEqual([
            'content.comment.approve', 'content.comment.approve', 'content.comment.approve', 'content.comment.spam', 'content.comment.delete', 'content.comment.pending', 'content.comment.pending',
        ]);
        // deleting the article removes its comments
        const article = (await admin('get', '/comments?size=1', undefined, tokens.mod)).body.items[0].articleId;
        await request(h.cli.app).delete(`${ADMIN}/articles/${article}`).set('Authorization', `Bearer ${tokens.mod}`).expect(204);
        expect((await admin('get', '/comments', undefined, tokens.mod)).body.total).toBe(0);
    });

    it('comments of an unpublished article do not exist publicly', async () => {
        const { post, admin, h } = await start(kind);
        const draft = (await admin('post', '/articles', { kind: 'article', title: 'Draft' })).body;
        expect((await post({ body: 'x', authorName: 'g' }, undefined, draft.slug)).status).toBe(404);
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/${draft.slug}/comments`)).status).toBe(404);
    });
});
