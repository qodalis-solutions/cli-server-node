import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { ARTICLE_STATUSES, ContentError, ContentPermissions } from './model';
import * as v from './validation';
import { SYSTEM_CALLER, type ContentCaller, type ContentService } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/cli-server-node
// (mountPlugin registers `mcpProviders` with the server's MCP endpoint).
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'array'; description?: string; default?: unknown; items?: { type: 'string' }; enum?: string[] };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };
type ToolContext = { auth?: { userId?: string; userName?: string; permissions?: string[] } };

/** An MCP tool of the content plugin (structurally the server's `McpTool`). */
export interface ContentMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): ContentMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: Record<string, unknown>, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: value, isError: false });

function callerOf(context: ToolContext): ContentCaller {
    const auth = context.auth;
    if (!auth) return SYSTEM_CALLER;
    return { name: auth.userName, userId: auth.userId, signedIn: true, can: (p) => hasCliPermission(auth.permissions, p) };
}

/**
 * Content tools: `content_articles_list`, `content_article_get` (`content:read`), `content_comments_queue`
 * (`comments:moderate`) are read-only; `content_articles_update_status` (`content:write`; publishing also needs
 * `content:publish`), `content_comments_moderate` (`comments:moderate`) and `content_sources_fetch` (`content:sources`)
 * change data and are left out of a read-only server.
 */
export class ContentMcpToolProvider {
    readonly name = 'content';

    constructor(private readonly service: ContentService) {}

    getTools(): ContentMcpTool[] {
        const s = this.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: ContentCaller) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
                try {
                    return await fn(args, callerOf(context));
                } catch (err) {
                    return { text: err instanceof ContentError || err instanceof Error ? err.message : String(err), isError: true };
                }
            };
        const ids = (args: Record<string, unknown>): string[] => (Array.isArray(args.ids) ? args.ids.filter((i): i is string => typeof i === 'string') : []);
        return [
            {
                name: 'content_articles_list',
                description: 'Lists articles (any status) newest first: id, slug, title, kind, status, language, published date, comments. Filter by status, kind, source, a text in the title, excerpt or body',
                inputSchema: schema({
                    status: { type: 'string', description: `One of: ${ARTICLE_STATUSES.join(', ')}` },
                    kind: { type: 'string', description: 'article or link' },
                    source: { type: 'string', description: 'The importer source id' },
                    q: { type: 'string', description: 'Text to search' },
                    page: { type: 'integer', description: 'Page, from 1', default: 1 },
                    size: { type: 'integer', description: 'Articles per page (1-100)', default: 20 },
                }),
                requiredPermissions: [ContentPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const query = s.parseArticleQuery(
                        Object.fromEntries(['status', 'kind', 'source', 'q'].filter((k) => typeof args[k] === 'string' && args[k]).map((k) => [k, args[k]])),
                        { pub: false },
                    );
                    const { skip, size } = v.pageParams({ page: args.page, size: args.size });
                    const { items, total } = await s.listArticles({ ...query, skip, take: size });
                    const text = items.map((a) => `${a.id} ${a.status.padEnd(9)} ${a.slug}: ${a.title}`).join('\n');
                    return json({ items: items.map((a) => s.summaryJson(a)), total }, text || 'No articles');
                }),
            },
            {
                name: 'content_article_get',
                description: 'One article by id or slug, with its body, SEO fields, revision and old slugs',
                inputSchema: schema({ id: { type: 'string', description: 'The article id or slug' } }, ['id']),
                requiredPermissions: [ContentPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.getArticleJson(String(args.id ?? ''))) })),
            },
            {
                name: 'content_articles_update_status',
                description: 'Sets the status of articles: published (needs content:publish), hidden (never public, never imported again), archived or draft',
                inputSchema: schema(
                    { ids: { type: 'array', items: { type: 'string' }, description: 'Article ids' }, status: { type: 'string', description: 'published, hidden, archived or draft' } },
                    ['ids', 'status'],
                ),
                requiredPermissions: [ContentPermissions.Write],
                call: guarded(async (args, caller) => {
                    const actions: Record<string, string> = { published: 'publish', hidden: 'hide', archived: 'archive', draft: 'draft' };
                    const action = actions[String(args.status ?? '')];
                    if (!action) return { text: 'status must be one of: published, hidden, archived, draft', isError: true };
                    const result = await s.bulkArticles({ ids: ids(args), action }, caller);
                    return json({ ...result }, `Updated ${result.updated} article(s) to ${String(args.status)}`);
                }),
            },
            {
                name: 'content_comments_queue',
                description: 'The comments awaiting moderation, newest first: article, author, text, reports',
                inputSchema: schema({ page: { type: 'integer', default: 1 }, size: { type: 'integer', description: 'Comments per page (1-100)', default: 20 } }),
                requiredPermissions: [ContentPermissions.ModerateComments],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const result = await s.listAdminComments({ status: 'pending', page: args.page, size: args.size });
                    const text = result.items.map((c) => `${c.id} [${c.articleTitle}] ${c.authorName}: ${c.body.slice(0, 120)}`).join('\n');
                    return json({ ...result }, text || 'No comments awaiting moderation');
                }),
            },
            {
                name: 'content_comments_moderate',
                description: 'Approves, marks as spam, deletes or sets back to pending the comments with these ids',
                inputSchema: schema(
                    { ids: { type: 'array', items: { type: 'string' }, description: 'Comment ids' }, action: { type: 'string', description: 'approve, spam, delete or pending' } },
                    ['ids', 'action'],
                ),
                requiredPermissions: [ContentPermissions.ModerateComments],
                annotations: { destructiveHint: true },
                call: guarded(async (args, caller) => {
                    const result = await s.bulkComments({ ids: ids(args), action: args.action }, caller);
                    return json({ ...result }, `Updated ${result.updated} comment(s)`);
                }),
            },
            {
                name: 'content_sources_fetch',
                description: 'Fetches a feed importer source now: how many items were read, added and skipped',
                inputSchema: schema({ id: { type: 'string', description: 'The source id' } }, ['id']),
                requiredPermissions: [ContentPermissions.Sources],
                call: guarded(async (args, caller) => {
                    const result = await s.fetchSource(String(args.id ?? ''), caller);
                    return { ...json({ ...result }, result.error ? `Fetch failed: ${result.error}` : `Fetched ${result.fetched} item(s): ${result.added} added, ${result.skipped} skipped`), isError: !!result.error };
                }),
            },
        ];
    }
}
