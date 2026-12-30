import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdPaging,
    col,
    getQdCaller,
    getPositionals,
    type CliOutputTone,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { hasQdPermission } from '@qodalis/server-abstractions';
import { ContentError, ContentPermissions, type ArticleStatus } from './model';
import { SYSTEM_CALLER, type ContentCaller, type ContentService } from './service';

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) one who may do everything. */
export function terminalCaller(): ContentCaller {
    const caller = getQdCaller();
    if (!caller) return SYSTEM_CALLER;
    return { name: caller.userName, userId: caller.userId, signedIn: true, can: (p) => hasQdPermission(caller.permissions, p) };
}

const errorText = (err: unknown) => (err instanceof ContentError || err instanceof Error ? err.message : String(err));

function fail(out: ICliOutput, err: unknown): number {
    out.error(`Error: ${errorText(err)}`);
    return 1;
}

const STATUS_TONES: Record<string, CliOutputTone> = { published: 'success', scheduled: 'info', draft: 'warning', hidden: 'muted', archived: 'muted', pending: 'warning', approved: 'success', spam: 'error', deleted: 'muted' };
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const idsOf = (command: CliProcessCommand): string[] => getPositionals(command);

abstract class ContentProcessor extends CliCommandProcessor {
    constructor(protected readonly service: ContentService) {
        super();
    }
}

class ArticlesListProcessor extends ContentProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists articles: status, kind, language, publish date and comments';
    requiredPermissions = [ContentPermissions.Read];
    parameters = [
        new CliCommandParameterDescriptor('status', 'draft, scheduled, published, hidden or archived', false, 'string'),
        new CliCommandParameterDescriptor('source', 'Only the articles of this importer source', false, 'string'),
        new CliCommandParameterDescriptor('q', 'Text in the title, excerpt or body', false, 'string'),
        jsonParam,
        ...QdPaging.parameters(),
    ];
    examples = [{ command: 'content articles list --status draft --source ecb', description: 'Drafts imported from the source ecb' }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const args = command.args ?? {};
            const query = this.service.parseArticleQuery(
                { ...(args.status ? { status: String(args.status) } : {}), ...(args.source ? { source: String(args.source) } : {}), ...(args.q ? { q: String(args.q) } : {}) },
                { pub: false },
            );
            const { items, total } = await this.service.listArticles({ ...query, skip: page.skip, take: page.take });
            if (args.json) {
                out.text(JSON.stringify({ items: items.map((a) => this.service.summaryJson(a)), total }, null, 2));
                return 0;
            }
            if (items.length === 0) {
                out.info('No articles.');
                return 0;
            }
            out.table(
                items.map((a) => [a.id, a.slug, a.title, a.kind, a.status, a.language, a.publishedAt, a.commentCount]),
                [col.code('Id'), col.code('Slug'), col.text('Title'), col.text('Kind'), col.status('Status', STATUS_TONES), col.text('Language'), col.datetime('Published'), col.number('Comments')],
                { page, total, rowCommand: items.map((a) => `content articles show ${a.id}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ArticlesShowProcessor extends ContentProcessor {
    command = 'show';
    readOnly = true;
    description = 'Shows an article by id or slug';
    acceptsValue = true;
    requiredPermissions = [ContentPermissions.Read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const ref = idsOf(command)[0];
            if (!ref) return fail(out, 'name the article: content articles show <id|slug>');
            const article = await this.service.getArticleJson(ref);
            if (command.args?.json) {
                out.text(JSON.stringify(article, null, 2));
                return 0;
            }
            out.heading(article.title, { icon: 'file' });
            out.keyValue([
                { key: 'Id', value: article.id },
                { key: 'Slug', value: article.slug },
                { key: 'Kind', value: article.kind },
                { key: 'Status', value: article.status },
                { key: 'Language', value: article.language },
                { key: 'Published', value: article.publishedAt ?? '' },
                { key: 'Source', value: article.sourceUrl ?? '' },
                { key: 'Categories', value: article.categories.join(', ') },
                { key: 'Tags', value: article.tags.join(', ') },
                { key: 'Comments', value: `${article.commentCount} (${article.commentsMode})` },
                { key: 'Revision', value: String(article.revision) },
            ]);
            if (article.excerpt) out.text(article.excerpt);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ArticleStatusProcessor extends ContentProcessor {
    acceptsValue = true;
    constructor(service: ContentService, readonly command: string, readonly description: string, private readonly action: 'publish' | 'hide' | 'delete', readonly requiredPermissions: string[]) {
        super(service);
        if (action === 'delete') this.destructive = true;
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const refs = idsOf(command);
            if (refs.length === 0) return fail(out, `name the articles: content articles ${this.command} <id|slug>...`);
            const caller = terminalCaller();
            const ids: string[] = [];
            for (const ref of refs) {
                const found = await this.service.lookupArticle(ref);
                if (!found) return fail(out, `article not found: ${ref}`);
                ids.push(found.article.id);
            }
            const { updated } = await this.service.bulkArticles({ ids, action: this.action }, caller);
            out.success(`${this.action === 'delete' ? 'Deleted' : this.action === 'publish' ? 'Published' : 'Hidden'} ${updated} article(s).`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ArticlesProcessor extends CliCommandProcessor {
    command = 'articles';
    description = 'Articles and news links: list, show, publish, hide, rm';
    processors: ICliCommandProcessor[];
    private readonly list: ArticlesListProcessor;
    constructor(service: ContentService) {
        super();
        this.list = new ArticlesListProcessor(service);
        this.processors = [
            this.list,
            new ArticlesShowProcessor(service),
            new ArticleStatusProcessor(service, 'publish', 'Publishes articles (by id or slug)', 'publish', [ContentPermissions.Publish]),
            new ArticleStatusProcessor(service, 'hide', 'Hides articles: never public, never imported again', 'hide', [ContentPermissions.Write]),
            new ArticleStatusProcessor(service, 'rm', 'Deletes articles and their rows (prefer hide: a deleted imported link comes back)', 'delete', [ContentPermissions.Admin]),
        ];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class SourcesListProcessor extends ContentProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the feed importer sources: interval, last fetch and last error';
    requiredPermissions = [ContentPermissions.Sources];
    parameters = [jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const size = Math.min(Math.max(page.take, 1), 100);
            const { items, total } = await this.service.listSources({ page: Math.floor(page.skip / size) + 1, size });
            if (command.args?.json) {
                out.text(JSON.stringify({ items, total }, null, 2));
                return 0;
            }
            if (items.length === 0) {
                out.info('No sources.');
                return 0;
            }
            out.table(
                items.map((s) => [s.id, s.name, s.enabled ? 'enabled' : 'disabled', s.intervalMinutes, s.requireApproval ? 'yes' : 'no', s.lastFetchedAt, s.lastError ?? '']),
                [col.code('Id'), col.text('Name'), col.text('State'), col.number('Every (min)'), col.text('Approval'), col.datetime('Last fetched'), col.text('Last error')],
                { page: { skip: page.skip, take: size }, total, rowCommand: items.map((s) => `content sources fetch ${s.id}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SourcesFetchProcessor extends ContentProcessor {
    command = 'fetch';
    description = 'Fetches a source now: items read, added and skipped';
    acceptsValue = true;
    requiredPermissions = [ContentPermissions.Sources];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = idsOf(command)[0];
            if (!id) return fail(out, 'name the source: content sources fetch <id>');
            const result = await this.service.fetchSource(id, terminalCaller());
            if (result.error) {
                out.error(`Fetch failed: ${result.error}`);
                return 1;
            }
            out.success(`Fetched ${result.fetched} item(s): ${result.added} added, ${result.skipped} skipped.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SourcesProcessor extends CliCommandProcessor {
    command = 'sources';
    description = 'Feed importer sources: list, fetch';
    processors: ICliCommandProcessor[];
    private readonly list: SourcesListProcessor;
    constructor(service: ContentService) {
        super();
        this.list = new SourcesListProcessor(service);
        this.processors = [this.list, new SourcesFetchProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class CommentsQueueProcessor extends ContentProcessor {
    command = 'queue';
    readOnly = true;
    description = 'Lists the comments awaiting moderation';
    requiredPermissions = [ContentPermissions.ModerateComments];
    parameters = [jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command, 20);
            const size = Math.min(page.take, 100);
            const { items, total } = await this.service.listAdminComments({ status: 'pending', size: String(size), page: String(Math.floor(page.skip / size) + 1) });
            if (command.args?.json) {
                out.text(JSON.stringify({ items, total }, null, 2));
                return 0;
            }
            if (items.length === 0) {
                out.info('No comments awaiting moderation.');
                return 0;
            }
            out.table(
                items.map((c) => [c.id, c.articleTitle, c.authorName, c.body.replace(/\s+/g, ' ').slice(0, 120), c.reportCount, c.createdAt]),
                [col.code('Id'), col.text('Article'), col.text('Author'), col.text('Comment'), col.number('Reports'), col.datetime('Posted')],
                { page: { skip: page.skip, take: size }, total },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class CommentActionProcessor extends ContentProcessor {
    acceptsValue = true;
    requiredPermissions = [ContentPermissions.ModerateComments];
    constructor(service: ContentService, readonly command: string, readonly description: string, private readonly action: 'approve' | 'spam' | 'delete') {
        super(service);
        if (action === 'delete') this.destructive = true;
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const ids = idsOf(command);
            if (ids.length === 0) return fail(out, `name the comments: content comments ${this.command} <id>...`);
            const { updated } = await this.service.bulkComments({ ids, action: this.action }, terminalCaller());
            out.success(`${updated} comment(s) ${this.action === 'approve' ? 'approved' : this.action === 'spam' ? 'marked as spam' : 'deleted'}.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class CommentsProcessor extends CliCommandProcessor {
    command = 'comments';
    description = 'Comment moderation: queue, approve, spam, rm';
    processors: ICliCommandProcessor[];
    private readonly queue: CommentsQueueProcessor;
    constructor(service: ContentService) {
        super();
        this.queue = new CommentsQueueProcessor(service);
        this.processors = [
            this.queue,
            new CommentActionProcessor(service, 'approve', 'Approves comments', 'approve'),
            new CommentActionProcessor(service, 'spam', 'Marks comments as spam', 'spam'),
            new CommentActionProcessor(service, 'rm', 'Deletes comments (kept for counts and audit)', 'delete'),
        ];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.queue.handleOutputAsync(command, out);
    }
}

class StatsProcessor extends ContentProcessor {
    command = 'stats';
    readOnly = true;
    description = 'Articles per status, comments awaiting moderation, sources and the last import';
    requiredPermissions = [ContentPermissions.Read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const stats = await this.service.stats();
            if (command.args?.json) {
                out.text(JSON.stringify(stats, null, 2));
                return 0;
            }
            out.table(
                (Object.entries(stats.articles) as Array<[ArticleStatus, number]>).map(([status, count]) => [status, count]),
                [col.status('Status', STATUS_TONES), col.number('Articles')],
            );
            out.keyValue([
                { key: 'Comments awaiting moderation', value: String(stats.pendingComments) },
                { key: 'Sources', value: String(stats.sources) },
                { key: 'Last import', value: stats.lastImport ?? 'never' },
            ]);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

/** `content`: `articles list|show|publish|hide|rm`, `sources list|fetch`, `comments queue|approve|spam|rm`, `stats`. */
export class CliContentCommandProcessor extends CliCommandProcessor {
    command = 'content';
    description = 'Content: articles, news links, feed importer sources and comment moderation';
    module = 'content';
    icon = '📰';
    processors: ICliCommandProcessor[];
    private readonly stats: StatsProcessor;

    constructor(service: ContentService) {
        super();
        this.stats = new StatsProcessor(service);
        this.processors = [new ArticlesProcessor(service), new SourcesProcessor(service), new CommentsProcessor(service), this.stats];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.stats.handleOutputAsync(command, out);
    }
}
