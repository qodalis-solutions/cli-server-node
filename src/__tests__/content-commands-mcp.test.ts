/** The content plugin's terminal commands and MCP tools: output, permissions, read-only, errors, paging. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, PUBLIC, fixture, recordedFeeds, startContent, type Harness } from './content/content-test-helpers';
import { protect, runCommand } from './command-test-helpers';

const MCP = '/api/qcli/mcp';
const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: { mcp?: boolean } = {}) {
    const feeds = recordedFeeds({ 'https://feeds.example/ecb.xml': fixture('rss.xml') });
    const h = await startContent('memory', {
        server: options.mcp ? { mcp: true } : {},
        configure: (b) => {
            b.setFetcher(feeds.fetcher as any);
            b.addSource({ id: 'ecb', name: 'ECB', feedUrl: 'https://feeds.example/ecb.xml', requireApproval: true });
        },
    });
    harnesses.push(h);
    const api = (method: 'post' | 'put', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
    return { h, api };
}

describe('content terminal commands', () => {
    it('articles list: a table with paging, filters and --json; show by id or slug; empty state', async () => {
        const { h, api } = await start();
        expect((await runCommand(h.cli, 'content articles list')).plain).toContain('No articles');
        await api('post', '/articles', { kind: 'article', title: 'Alpha post', status: 'published' });
        await api('post', '/articles', { kind: 'article', title: 'Beta draft', body: 'needle' });
        const list = await runCommand(h.cli, 'content articles list', undefined, { outputVersion: 2 });
        const table = list.body.outputs.find((o: any) => o.type === 'table');
        expect(table.columns.map((c: any) => c.title ?? c.header ?? c.label)).toEqual(expect.arrayContaining(['Title', 'Status']));
        expect(table.rows).toHaveLength(2);
        expect((await runCommand(h.cli, 'content articles list --status draft')).plain).toMatch(/Beta draft/);
        expect((await runCommand(h.cli, 'content articles list --status draft')).plain).not.toMatch(/Alpha/);
        expect((await runCommand(h.cli, 'content articles list --q needle')).plain).toMatch(/Beta draft/);
        const paged = JSON.parse((await runCommand(h.cli, 'content articles list --json --take 1 --skip 1')).text.replace(/^[^{]*/, ''));
        expect([paged.items.length, paged.total]).toEqual([1, 2]);
        const bad = await runCommand(h.cli, 'content articles list --status nope');
        expect(bad.plain).toMatch(/Error: status must be one of/);
        expect(bad.exitCode).toBe(1);
        const show = await runCommand(h.cli, 'content articles show alpha-post');
        expect(show.plain).toMatch(/Alpha post/);
        expect(show.plain).toMatch(/published/);
        expect((await runCommand(h.cli, 'content articles show nope')).plain).toMatch(/Error: article not found/);
        expect((await runCommand(h.cli, 'content articles show')).plain).toMatch(/name the article/);
    });

    it('publish, hide and rm take ids or slugs, several at once; errors say which', async () => {
        const { h, api } = await start();
        const a = (await api('post', '/articles', { kind: 'article', title: 'One' })).body;
        const b = (await api('post', '/articles', { kind: 'article', title: 'Two' })).body;
        expect((await runCommand(h.cli, `content articles publish ${a.id} two`)).plain).toMatch(/Published 2 article/);
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/one`)).status).toBe(200);
        expect((await runCommand(h.cli, 'content articles hide one')).plain).toMatch(/Hidden 1 article/);
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/one`)).status).toBe(404);
        expect((await runCommand(h.cli, 'content articles publish nope')).plain).toMatch(/Error: article not found: nope/);
        expect((await runCommand(h.cli, `content articles rm ${a.id} ${b.id}`)).plain).toMatch(/Deleted 2 article/);
        expect((await runCommand(h.cli, 'content articles rm')).plain).toMatch(/name the articles/);
    });

    it('sources list and fetch; comments queue, approve, spam, rm; stats', async () => {
        const { h, api } = await start();
        expect((await runCommand(h.cli, 'content sources list')).plain).toMatch(/ECB/);
        expect(JSON.parse((await runCommand(h.cli, 'content sources list --json --take 1')).plain).total).toBeGreaterThanOrEqual(1);
        expect((await runCommand(h.cli, 'content sources list --json --skip 5 --take 1')).plain).toContain('"items": []');
        expect((await runCommand(h.cli, 'content sources fetch ecb')).plain).toMatch(/Fetched 5 item\(s\): 3 added, 2 skipped/);
        expect((await runCommand(h.cli, 'content sources fetch nope')).plain).toMatch(/Error: source not found/);
        await api('put', '/sources/ecb', { feedUrl: 'https://feeds.example/missing.xml' });
        const failed = await runCommand(h.cli, 'content sources fetch ecb');
        expect([failed.plain.includes('Fetch failed: the feed answered HTTP 404'), failed.exitCode]).toEqual([true, 1]);
        expect((await runCommand(h.cli, 'content comments queue')).plain).toMatch(/No comments awaiting/);
        await api('put', '/settings', { allowGuests: true });
        const art = (await api('post', '/articles', { kind: 'article', title: 'Talk', status: 'published' })).body;
        const ids: string[] = [];
        for (const n of ['c1', 'c2', 'c3']) ids.push((await request(h.cli.app).post(`${PUBLIC}/articles/${art.slug}/comments`).send({ body: `comment ${n}`, authorName: n })).body.id);
        const queue = await runCommand(h.cli, 'content comments queue');
        expect(queue.plain).toMatch(/comment c1/);
        expect((await runCommand(h.cli, `content comments approve ${ids[0]}`)).plain).toMatch(/1 comment\(s\) approved/);
        expect((await runCommand(h.cli, `content comments spam ${ids[1]}`)).plain).toMatch(/1 comment\(s\) marked as spam/);
        expect((await runCommand(h.cli, `content comments rm ${ids[2]} ${ids[0]}`)).plain).toMatch(/2 comment\(s\) deleted/);
        expect((await runCommand(h.cli, 'content comments approve')).plain).toMatch(/name the comments/);
        const stats = await runCommand(h.cli, 'content stats');
        expect(stats.plain).toMatch(/Comments awaiting moderation/);
        const json = JSON.parse((await runCommand(h.cli, 'content stats --json')).text.replace(/^[^{]*/, ''));
        expect(json).toMatchObject({ pendingComments: 0, sources: 1 });
        expect(json.articles.draft).toBe(3);
        // `content` alone shows the stats
        expect((await runCommand(h.cli, 'content')).plain).toMatch(/Comments awaiting moderation/);
    });

    it('the signed-in user is the actor of what a command changes', async () => {
        const h = await startContent('memory');
        harnesses.push(h);
        const { plugin, tokens } = await protect(h.cli, { editor: ['commands:execute', 'content:read', 'content:write', 'content:publish'] });
        disposables.push(() => plugin.dispose());
        await h.plugin.service.createArticle({ kind: 'article', title: 'By editor' }, { signedIn: false, can: () => true });
        expect((await runCommand(h.cli, 'content articles publish by-editor', tokens.editor)).plain).toMatch(/Published 1/);
        const entry = h.audit.find((e) => e.event === 'content.article.publish')!;
        expect(entry).toMatchObject({ username: 'editor', actor: 'editor' });
    });
});

describe('content MCP tools', () => {
    async function mcp() {
        const { h, api } = await start({ mcp: true });
        let id = 1;
        const rpc = (method: string, params?: unknown, token?: string) => {
            const req = request(h.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
            if (token) req.set('Authorization', `Bearer ${token}`);
            return req.send({ jsonrpc: '2.0', id: id++, method, ...(params !== undefined ? { params } : {}) });
        };
        // the plugin's own tools; every command is a tool too (content_articles_show, ...), with its own permissions
        const own = new Set(h.plugin.mcpProviders[0].getTools().map((t) => t.name));
        const tools = async (token?: string): Promise<any[]> => (await rpc('tools/list', {}, token)).body.result.tools.filter((t: any) => own.has(t.name));
        const call = async (name: string, args: Record<string, unknown> = {}, token?: string) => (await rpc('tools/call', { name, arguments: args }, token)).body.result;
        return { h, api, rpc, tools, call };
    }

    it('lists the six tools with their hints: reads are read-only, changes are not', async () => {
        const { tools } = await mcp();
        const list = await tools();
        expect(list.map((t) => t.name).sort()).toEqual(['content_article_get', 'content_articles_list', 'content_articles_update_status', 'content_comments_moderate', 'content_comments_queue', 'content_sources_fetch']);
        const hint = (name: string) => list.find((t) => t.name === name).annotations;
        expect(hint('content_articles_list')).toEqual({ readOnlyHint: true });
        expect(hint('content_article_get')).toEqual({ readOnlyHint: true });
        expect(hint('content_comments_queue')).toEqual({ readOnlyHint: true });
        expect(hint('content_articles_update_status')?.readOnlyHint).toBeUndefined();
        expect(hint('content_comments_moderate')?.readOnlyHint).toBeUndefined();
        expect(hint('content_sources_fetch')?.readOnlyHint).toBeUndefined();
    });

    it('lists and gets articles, updates their status, fetches a source, moderates comments', async () => {
        const { api, call, h } = await mcp();
        const a = (await api('post', '/articles', { kind: 'article', title: 'Via MCP', body: 'text' })).body;
        const list = await call('content_articles_list', { status: 'draft', q: 'mcp', size: 5 });
        expect(list.isError).toBe(false);
        expect(list.structuredContent.items.map((i: any) => i.id)).toEqual([a.id]);
        expect(list.content[0].text).toContain('Via MCP');
        expect((await call('content_article_get', { id: 'via-mcp' })).structuredContent).toMatchObject({ id: a.id, body: 'text', revision: 1 });
        expect((await call('content_article_get', { id: 'nope' })).isError).toBe(true);
        expect((await call('content_articles_update_status', { ids: [a.id], status: 'published' })).structuredContent).toEqual({ updated: 1 });
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/via-mcp`)).status).toBe(200);
        expect((await call('content_articles_update_status', { ids: [a.id], status: 'bogus' })).isError).toBe(true);
        const fetched = await call('content_sources_fetch', { id: 'ecb' });
        expect(fetched.structuredContent).toEqual({ fetched: 5, added: 3, skipped: 2 });
        expect((await call('content_sources_fetch', { id: 'nope' })).isError).toBe(true);
        await api('put', '/settings', { allowGuests: true });
        const c = (await request(h.cli.app).post(`${PUBLIC}/articles/via-mcp/comments`).send({ body: 'hi there', authorName: 'g' })).body;
        const queue = await call('content_comments_queue', {});
        expect(queue.structuredContent.items.map((i: any) => i.id)).toEqual([c.id]);
        expect((await call('content_comments_moderate', { ids: [c.id], action: 'approve' })).structuredContent).toEqual({ updated: 1 });
        expect((await call('content_comments_moderate', { ids: [c.id], action: 'bogus' })).isError).toBe(true);
        expect((await call('content_comments_queue', {})).structuredContent.items).toEqual([]);
    });

    it('need the permissions on a protected server: hidden from the list and refused', async () => {
        const { h, api, tools, call } = await mcp();
        const a = (await api('post', '/articles', { kind: 'article', title: 'Guarded' })).body;
        const { plugin, tokens } = await protect(h.cli, {
            reader: ['commands:execute', 'content:read'],
            writer: ['commands:execute', 'content:read', 'content:write'],
            mod: ['commands:execute', 'comments:moderate'],
            src: ['commands:execute', 'content:sources'],
            publisher: ['commands:execute', 'content:write', 'content:publish'],
        });
        disposables.push(() => plugin.dispose());
        expect((await tools(tokens.reader)).map((t) => t.name).sort()).toEqual(['content_article_get', 'content_articles_list']);
        expect((await tools(tokens.mod)).map((t) => t.name).sort()).toEqual(['content_comments_moderate', 'content_comments_queue']);
        expect((await tools(tokens.src)).map((t) => t.name)).toEqual(['content_sources_fetch']);
        expect((await tools(tokens.writer)).map((t) => t.name).sort()).toEqual(['content_article_get', 'content_articles_list', 'content_articles_update_status']);
        // publishing needs content:publish on top of the tool's content:write
        const refused = await call('content_articles_update_status', { ids: [a.id], status: 'published' }, tokens.writer);
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toMatch(/missing permission content:publish/);
        expect((await call('content_articles_update_status', { ids: [a.id], status: 'hidden' }, tokens.writer)).isError).toBe(false);
        expect((await call('content_articles_update_status', { ids: [a.id], status: 'published' }, tokens.publisher)).isError).toBe(false);
    });
});
