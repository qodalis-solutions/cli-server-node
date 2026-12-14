/**
 * The content plugin on a protected server: the permission catalog and what each admin route needs (the route's own
 * permission from the plugin, and the service's checks for publishing, restoring and deleting), the public routes
 * (reads open, comment writes need a user), terminal commands and MCP tools.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, PUBLIC, startContent, type Harness } from './content/content-test-helpers';
import { protect, runCommand, subPermissions } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function protectedServer(options: { mcp?: boolean } = {}) {
    const h = await startContent('memory', { server: options.mcp ? { mcp: true } : {} });
    harnesses.push(h);
    const { plugin, tokens } = await protect(h.cli, {
        none: ['commands:execute'],
        reader: ['commands:execute', 'content:read'],
        writer: ['commands:execute', 'content:read', 'content:write'],
        publisher: ['commands:execute', 'content:write', 'content:publish'],
        sources: ['commands:execute', 'content:sources'],
        mod: ['commands:execute', 'comments:moderate'],
        admin: ['commands:execute', 'content:admin'],
        editor: ['commands:execute', 'content:read', 'content:write', 'content:publish', 'content:admin', 'content:sources', 'comments:moderate'],
    });
    disposables.push(() => plugin.dispose());
    const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, token?: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return body ? r.send(body) : r;
    };
    // an article, a published one with a comment, a source and a category to address
    const draft = (await call('post', '/articles', tokens.editor, { kind: 'article', title: 'Draft' })).body;
    const live = (await call('post', '/articles', tokens.editor, { kind: 'article', title: 'Live', status: 'published' })).body;
    await call('post', '/sources', tokens.editor, { id: 's1', name: 'S1', feedUrl: 'https://feeds.example/s1.xml' });
    const cat = (await call('post', '/categories', tokens.editor, { name: 'Cat' })).body;
    return { h, tokens, call, draft, live, cat };
}

describe('content permissions', () => {
    it('the six permissions are in the catalog, group Content, with their texts', async () => {
        const h = await startContent('memory');
        harnesses.push(h);
        const entries = h.cli.builder.permissions.all().filter((p: any) => p.group === 'Content');
        expect(entries.map((p: any) => [p.name, p.surface])).toEqual([
            ['content:read', 'cli'],
            ['content:write', 'cli'],
            ['content:publish', 'cli'],
            ['content:sources', 'cli'],
            ['comments:moderate', 'cli'],
            ['content:admin', 'cli'],
        ]);
        expect(entries.every((p: any) => p.description.length > 10)).toBe(true);
    });

    it('every admin route refuses a missing session (401) and the roles without its permission (403)', async () => {
        const { tokens, call, draft, live, cat } = await protectedServer();
        type Route = [method: 'get' | 'post' | 'put' | 'delete', path: string, body: object | undefined, allowed: string[]];
        const routes: Route[] = [
            ['get', '/stats', undefined, ['reader', 'writer']],
            ['get', '/articles', undefined, ['reader', 'writer']],
            ['get', `/articles/${draft.id}`, undefined, ['reader', 'writer']],
            ['get', `/articles/${draft.id}/revisions`, undefined, ['reader', 'writer']],
            ['get', `/articles/${draft.id}/revisions/1`, undefined, ['reader', 'writer']],
            ['get', '/categories', undefined, ['reader', 'writer']],
            ['get', '/taxonomies', undefined, ['reader', 'writer']],
            ['post', '/articles', { kind: 'article', title: 'New' }, ['writer', 'publisher']],
            ['put', `/articles/${draft.id}`, { body: 'x' }, ['writer', 'publisher']],
            ['post', '/articles/bulk', { ids: [draft.id], action: 'hide' }, ['writer', 'publisher']],
            ['post', '/categories', { name: 'More' }, ['writer', 'publisher']],
            ['put', `/categories/${cat.id}`, { name: 'Renamed' }, ['writer', 'publisher']],
            ['get', '/sources', undefined, ['sources']],
            ['get', '/sources/s1', undefined, ['sources']],
            ['post', '/sources', { name: 'S2', feedUrl: 'https://feeds.example/s2.xml' }, ['sources']],
            ['put', '/sources/s1', { name: 'S1b' }, ['sources']],
            ['post', '/sources/s1/fetch', undefined, ['sources']],
            ['delete', `/categories/${cat.id}`, undefined, ['writer', 'publisher']],
            ['get', '/comments', undefined, ['mod']],
            ['post', '/comments/bulk', { ids: ['x'], action: 'approve' }, ['mod']],
            ['get', '/settings', undefined, ['admin']],
            ['put', '/settings', { maxLinks: 3 }, ['admin']],
        ];
        for (const [method, path, body, allowed] of routes) {
            expect([path, method, (await call(method, path, undefined, body)).status]).toEqual([path, method, 401]);
            for (const role of ['none', 'reader', 'writer', 'publisher', 'sources', 'mod', 'admin']) {
                const status = (await call(method, path, tokens[role], body)).status;
                if (allowed.includes(role)) expect([path, method, role, status === 403]).toEqual([path, method, role, false]);
                else expect([path, method, role, status]).toEqual([path, method, role, 403]);
            }
            expect([path, method, (await call(method, path, tokens.editor, body)).status === 403]).toEqual([path, method, false]);
        }
        void live;
    });

    it('publishing, restoring and deleting need more than content:write', async () => {
        const { tokens, call, draft, live } = await protectedServer();
        // publish / schedule: content:publish
        expect((await call('put', `/articles/${draft.id}`, tokens.writer, { status: 'published' })).status).toBe(403);
        expect((await call('post', '/articles', tokens.writer, { kind: 'article', title: 'P', status: 'published' })).status).toBe(403);
        expect((await call('post', '/articles/bulk', tokens.writer, { ids: [draft.id], action: 'publish' })).status).toBe(403);
        expect((await call('post', '/articles', tokens.writer, { kind: 'article', title: 'S', status: 'scheduled', publishAt: '2030-01-01T00:00:00Z' })).status).toBe(403);
        expect((await call('put', `/articles/${draft.id}`, tokens.publisher, { status: 'published' })).status).toBe(200);
        // hiding is a write
        expect((await call('put', `/articles/${live.id}`, tokens.writer, { status: 'hidden' })).status).toBe(200);
        // restore: write + publish
        expect((await call('post', `/articles/${live.id}/revisions/1/restore`, tokens.writer)).status).toBe(403);
        expect((await call('post', `/articles/${live.id}/revisions/1/restore`, tokens.publisher)).status).toBe(200);
        // delete: content:admin (also the route's content:write)
        expect((await call('delete', `/articles/${live.id}`, tokens.writer)).status).toBe(403);
        expect((await call('delete', `/articles/${live.id}`, tokens.admin)).status).toBe(403); // admin lacks the route's content:write
        expect((await call('post', '/articles/bulk', tokens.writer, { ids: [live.id], action: 'delete' })).status).toBe(403);
        expect((await call('delete', `/articles/${live.id}`, tokens.editor)).status).toBe(204);
        // sources: deleting needs content:admin besides content:sources
        expect((await call('delete', '/sources/s1', tokens.sources)).status).toBe(403);
        expect((await call('delete', '/sources/s1', tokens.editor)).status).toBe(204);
        expect((await call('delete', `/categories/${(await call('get', '/categories', tokens.editor)).body.items[0].id}`, tokens.writer)).status).toBe(204);
    });

    it('the public API: reads need no session, comment writes need one', async () => {
        const { h, tokens, live } = await protectedServer();
        const get = (path: string) => request(h.cli.app).get(`${PUBLIC}${path}`);
        expect((await get('/articles')).status).toBe(200);
        expect((await get(`/articles/${live.slug}`)).status).toBe(200);
        expect((await get(`/articles/${live.slug}/comments`)).status).toBe(200);
        for (const p of ['/feed.xml', '/atom.xml', '/sitemap.xml']) expect([p, (await get(p)).status]).toEqual([p, 200]);
        expect((await request(h.cli.app).head(`${PUBLIC}/articles`)).status).toBe(200);
        // not public: comment writes, and nothing else of the CLI
        expect((await request(h.cli.app).post(`${PUBLIC}/articles/${live.slug}/comments`).send({ body: 'x' })).status).toBe(401);
        expect((await request(h.cli.app).post(`${PUBLIC}/articles/${live.slug}/comments`).set('Authorization', `Bearer ${tokens.none}`).send({ body: 'x' })).status).toBe(201);
        expect((await request(h.cli.app).get('/api/v1/qcli/commands')).status).toBe(401);
        expect((await request(h.cli.app).get(`${ADMIN}/articles`)).status).toBe(401);
        // an unknown public path is the plugin's 404, never an admin route
        expect((await get('/stats')).status).toBe(404);
        expect((await get('/settings')).status).toBe(404);
    });

    it('terminal commands carry the same permissions', async () => {
        const { h, tokens } = await protectedServer();
        expect(subPermissions(h.cli, 'content')).toMatchObject({ articles: undefined, sources: undefined, comments: undefined, stats: ['content:read'] });
        const articles = h.cli.registry.findProcessor('content')!.processors!.find((p) => p.command === 'articles')!;
        expect(Object.fromEntries(articles.processors!.map((p) => [p.command, p.requiredPermissions]))).toEqual({
            list: ['content:read'], show: ['content:read'], publish: ['content:publish'], hide: ['content:write'], rm: ['content:admin'],
        });
        const sources = h.cli.registry.findProcessor('content')!.processors!.find((p) => p.command === 'sources')!;
        expect(sources.processors!.map((p) => p.requiredPermissions)).toEqual([['content:sources'], ['content:sources']]);
        const comments = h.cli.registry.findProcessor('content')!.processors!.find((p) => p.command === 'comments')!;
        expect(comments.processors!.map((p) => p.requiredPermissions)).toEqual([['comments:moderate'], ['comments:moderate'], ['comments:moderate'], ['comments:moderate']]);
        expect((await runCommand(h.cli, 'content articles list', tokens.none)).status).toBe(403);
        expect((await runCommand(h.cli, 'content articles list', tokens.reader)).status).toBe(200);
        expect((await runCommand(h.cli, 'content comments queue', tokens.reader)).status).toBe(403);
        expect((await runCommand(h.cli, 'content comments queue', tokens.mod)).status).toBe(200);
        expect((await runCommand(h.cli, 'content sources list', tokens.mod)).status).toBe(403);
        expect((await runCommand(h.cli, 'content stats', tokens.reader)).status).toBe(200);
    });
});
