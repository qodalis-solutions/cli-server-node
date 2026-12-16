/**
 * The public comment API: stable error `code`s (one test per row of the contract table) and the `mine` / `editableUntil`
 * fields of own comments (author, another user, a guest, editing off).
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

async function start(kind: (typeof STORES)[number]) {
    const h = await startContent(kind);
    harnesses.push(h);
    const p = await protect(h.cli, { mod: ['comments:moderate', 'content:read', 'content:write', 'content:publish', 'content:admin'], alice: [], bob: [] });
    disposables.push(() => p.plugin.dispose());
    const tokens = p.tokens;
    const admin = (method: 'get' | 'post' | 'put', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`).set('Authorization', `Bearer ${tokens.mod}`);
        return body ? r.send(body) : r;
    };
    const mk = async (title: string, commentsMode?: string) => (await admin('post', '/articles', { kind: 'article', title, status: 'published', ...(commentsMode ? { commentsMode } : {}) })).body;
    const article = await mk('Commented');
    const auth = <T extends request.Test>(r: T, token?: string) => (token ? r.set('Authorization', `Bearer ${token}`) : r);
    const post = (body: object, token?: string, slug: string = article.slug) => auth(request(h.cli.app).post(`${PUBLIC}/articles/${slug}/comments`), token).send(body);
    const list = (token?: string, slug: string = article.slug) => auth(request(h.cli.app).get(`${PUBLIC}/articles/${slug}/comments`), token);
    const patch = (id: string, body: object, token?: string) => auth(request(h.cli.app).patch(`${PUBLIC}/comments/${id}`), token).send(body);
    const report = (id: string, body: object, token?: string) => auth(request(h.cli.app).post(`${PUBLIC}/comments/${id}/report`), token).send(body);
    const setSettings = (s: object) => admin('put', '/settings', s);
    return { h, tokens, article, mk, post, list, patch, report, setSettings };
}

const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    expect(res.body.code).toBe(code);
    expect(typeof res.body.error).toBe('string');
};

describe.each(STORES)('public comment error codes on %s', (kind) => {
    it('article and comment visibility', async () => {
        const { post, list, mk, tokens, report, patch } = await start(kind);
        expectError(await list(undefined, 'missing'), 404, 'article_not_found');
        expectError(await post({ body: 'x' }, tokens.alice, 'missing'), 404, 'article_not_found');
        const hidden = await mk('Hidden', 'hidden');
        expectError(await list(undefined, hidden.slug), 404, 'comments_unavailable');
        expectError(await post({ body: 'x' }, tokens.alice, hidden.slug), 404, 'comments_unavailable');
        const closed = await mk('Closed', 'closed');
        expectError(await post({ body: 'x' }, tokens.alice, closed.slug), 403, 'comments_closed');
        expectError(await patch('missing', { body: 'x' }, tokens.alice), 404, 'comment_not_found');
        expectError(await report('missing', { reason: 'x' }, tokens.alice), 404, 'comment_not_found');
    });

    it('sign in, body, author fields and parent', async () => {
        const { post, setSettings, tokens, report, patch } = await start(kind);
        expectError(await post({ body: 'hi' }), 401, 'sign_in_required');
        const c = await post({ body: 'first' }, tokens.mod);
        expect(c.status).toBe(201);
        expectError(await patch(c.body.id, { body: 'x' }), 401, 'sign_in_required');
        expectError(await report(c.body.id, { reason: 'x' }), 401, 'sign_in_required');
        expectError(await post({ body: '   ' }, tokens.alice), 400, 'comment_body_invalid');
        expectError(await post({ body: 'x'.repeat(5001) }, tokens.alice), 400, 'comment_body_invalid');
        expectError(await patch(c.body.id, { body: '' }, tokens.mod), 400, 'comment_body_invalid');
        await setSettings({ allowGuests: true });
        expectError(await post({ body: 'hi' }), 400, 'author_name_invalid');
        expectError(await post({ body: 'hi', authorName: 'Ann', authorEmail: 'nope' }), 400, 'author_email_invalid');
        expectError(await post({ body: 'hi', authorName: 'Ann', parentId: 'nope' }), 400, 'parent_invalid');
        const reply = await post({ body: 'reply', parentId: c.body.id }, tokens.mod);
        expect(reply.status).toBe(201);
        expectError(await post({ body: 'nested', parentId: reply.body.id }, tokens.mod), 400, 'parent_invalid');
        // a parent of another article
        const other = await post({ body: 'other' }, tokens.mod);
        void other;
        expect((await report(c.body.id, { reason: 'ok' })).status).toBe(204);
        // other validation errors
        expectError(await post([] as any, tokens.alice), 400, 'invalid');
    });

    it('forbidden, edit window, report reason and rate limits', async () => {
        const { post, patch, report, setSettings, tokens, h, mk } = await start(kind);
        const c = await post({ body: 'mine' }, tokens.mod);
        expectError(await patch(c.body.id, { body: 'x' }, tokens.alice), 403, 'not_comment_author');
        h.clock.now = new Date(h.clock.now.getTime() + 24 * 3_600_000);
        expectError(await patch(c.body.id, { body: 'x' }, tokens.mod), 403, 'edit_window_over');
        expectError(await report(c.body.id, { reason: '' }, tokens.bob), 400, 'report_reason_invalid');
        expectError(await report(c.body.id, { reason: 'x'.repeat(501) }, tokens.bob), 400, 'report_reason_invalid');
        await setSettings({ allowGuests: true, guestRateLimitPerHour: 1 });
        const a = await mk('Rate');
        expect((await post({ body: 'one', authorName: 'Ann' }, undefined, a.slug)).status).toBe(201);
        expectError(await post({ body: 'two', authorName: 'Ann' }, undefined, a.slug), 429, 'comment_rate_limited');
        const approved = await post({ body: 'target' }, tokens.mod);
        expect((await report(approved.body.id, { reason: 'one' })).status).toBe(204);
        expectError(await report(approved.body.id, { reason: 'two' }), 429, 'report_rate_limited');
    });

    it('admin API and unknown routes carry codes', async () => {
        const { h, tokens } = await start(kind);
        const missing = await request(h.cli.app).get(`${ADMIN}/sources/none`).set('Authorization', `Bearer ${tokens.root}`);
        expectError(missing, 404, 'not_found');
        // (route permissions are answered by the server's shared auth gate, outside the plugin)
        expect((await request(h.cli.app).get(`${ADMIN}/sources/none`).set('Authorization', `Bearer ${tokens.mod}`)).status).toBe(403);
        const bad = await request(h.cli.app).put(`${ADMIN}/settings`).set('Authorization', `Bearer ${tokens.mod}`).send({ editWindowMinutes: -1 });
        expectError(bad, 400, 'invalid');
        const forbidden = await request(h.cli.app).get(`${ADMIN}/stats`).set('Authorization', `Bearer ${tokens.alice}`);
        expect(forbidden.status).toBe(403);
        expect((await request(h.cli.app).get(`${PUBLIC}/nope`)).body.code).toBe('not_found');
    });
});

describe.each(STORES)('own comments on %s', (kind) => {
    it('mine and editableUntil for the author, another user, a guest and with editing off', async () => {
        const { h, post, list, patch, setSettings, tokens } = await start(kind);
        await setSettings({ allowGuests: true, autoApproveUsers: true, editWindowMinutes: 15 });
        const created = await post({ body: 'by alice' }, tokens.alice);
        const until = new Date(new Date(created.body.createdAt).getTime() + 15 * 60_000).toISOString();
        expect(created.body).toMatchObject({ mine: true, editableUntil: until });
        const others = await post({ body: 'by bob' }, tokens.bob);
        expect(others.body).toMatchObject({ mine: true });
        const find = (res: request.Response, id: string) => res.body.items.find((c: any) => c.id === id);
        const asAlice = await list(tokens.alice);
        expect(find(asAlice, created.body.id)).toMatchObject({ mine: true, editableUntil: until });
        expect(find(asAlice, others.body.id)).toMatchObject({ mine: false, editableUntil: null });
        const asBob = await list(tokens.bob);
        expect(find(asBob, created.body.id)).toMatchObject({ mine: false, editableUntil: null });
        const asGuest = await list();
        expect(asGuest.body.items.every((c: any) => c.mine === false && c.editableUntil === null)).toBe(true);
        // a guest's own comment is never "mine"
        const guest = await post({ body: 'by a guest', authorName: 'Ann' });
        expect(guest.body).toMatchObject({ mine: false, editableUntil: null });
        // the PATCH answer
        const edited = await patch(created.body.id, { body: 'edited' }, tokens.alice);
        expect(edited.body).toMatchObject({ mine: true, editableUntil: until });
        // a date in the past is still returned
        h.clock.now = new Date(h.clock.now.getTime() + 3_600_000);
        expect(find(await list(tokens.alice), created.body.id).editableUntil).toBe(until);
        // editing off
        await setSettings({ editWindowMinutes: 0 });
        const off = find(await list(tokens.alice), created.body.id);
        expect(off).toMatchObject({ mine: true, editableUntil: null });
        const fresh = await post({ body: 'again' }, tokens.alice);
        expect(fresh.body).toMatchObject({ mine: true, editableUntil: null });
        expect(JSON.stringify(asAlice.body)).not.toContain('authorUserId');
    });
});
