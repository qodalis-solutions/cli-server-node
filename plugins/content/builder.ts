import type { Router } from 'express';
import type { AuditEntry, QdEventDeclaration, IQdCache, QdConsoleModulePage, QdInstalledPlugin, IQdEventBus, ICliModule, IQdNotifications, IQdJob, QdJobOptions } from '@qodalis/server-abstractions';
import type { QdDatabases, QdMigrationSource, QdSqlConnection } from '@qodalis/server-plugin-databases';
import { createContentSiteSource } from './site-source';
import { eventFields } from '@qodalis/server-abstractions';
import { CliContentCommandProcessor } from './commands';
import { CONTENT_PERMISSION_ENTRIES, CONTENT_PREFIX, CONTENT_PUBLIC_PREFIX, createContentController } from './controller';
import { contentConsolePage } from './console-page';
import type { FeedFetcher } from './importer';
import { ContentMcpToolProvider } from './mcp';
import { MemoryContentStore } from './memory-store';
import type { ContentAuthorAvatarsHook, ContentCommenterHook, ContentImportHook, SourceRecord } from './model';
import { contentInstalledPlugin } from './package-info';
import { createPublicContentController } from './public-controller';
import { ContentService, type ContentServiceOptions } from './service';
import { SqlContentStore, type ContentTableOptions } from './sql-store';
import type { ContentStore } from './store';

export { CONTENT_PREFIX, CONTENT_PUBLIC_PREFIX, CONTENT_PERMISSION_ENTRIES };

/** The job scheduler the plugin registers its jobs on (the jobs plugin's `QdJobScheduler`, structurally). */
export interface ContentJobScheduler {
    register(job: IQdJob, options: QdJobOptions): string;
    get?(id: string): unknown;
    updateOptionsAsync?(id: string, updates: { interval?: string }): Promise<void>;
    pauseAsync?(id: string): Promise<void>;
    resumeAsync?(id: string): Promise<void>;
    /** Removes a job (the jobs plugin's scheduler has it). */
    unregister?(id: string): boolean;
}

/** A source given in code: the fields it sets win over what is stored; `id` and `feedUrl` are required. */
export type ContentSourceInput = Partial<Omit<SourceRecord, 'lastFetchedAt' | 'lastError' | 'name'>> & { id: string; feedUrl: string; name?: string };

export const PUBLISH_JOB_ID = 'content-publish-scheduled';
export const importJobId = (sourceId: string) => `content-import:${sourceId}`;

export const CONTENT_CHANGED_EVENT = 'content:changed';
/** The event the site plugin listens to (the name is `SITE_DATA_CHANGED_EVENT` of the abstractions; written out so this plugin needs nothing from the site plugin). */
const SITE_DATA_CHANGED = 'site:data-changed';

export interface QdContentPluginResult {
    /** The admin API (`/api/v1/qd/content`). */
    prefix: typeof CONTENT_PREFIX;
    router: Router;
    /** `content:read` GET and `content:write` changes; narrower paths for sources, comments and settings. */
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The public read API (`/api/qd/content/public`), served without sign-in (comment writes need a user or `allowGuests`). */
    assetRoutes: Array<{ prefix: string; handler: Router }>;
    /** `GET /api/qd/content/public/*` is open on a protected server. */
    publicRoutes: string[];
    /** The `content` terminal commands. */
    module: ICliModule;
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: QdInstalledPlugin;
    /** The Content page of the Qodalis Console (`/qd/content`), when its build is there. */
    consolePages: QdConsoleModulePage[];
    /** The `content_*` MCP tools. */
    mcpProviders: ContentMcpToolProvider[];
    service: ContentService;
    store: ContentStore;
    /** What the plugin shares with the others: the data source `site.sources:content` (articles for the site plugin). */
    shared: Array<{ name: string; value: unknown }>;
    /** Resolves once the store is ready, the code sources are saved and the jobs are registered; rejects when the schema fails. */
    ready: Promise<void>;
    setEventBus(eventBus: IQdEventBus): void;
    /** Receives the server's cache (the namespace `content`): public answers are kept in it and dropped when `content:changed` arrives. */
    setCache(cache: IQdCache): void;
    /** `content:changed`: published after every change, so every copy of the server drops its cached public answers. */
    events: QdEventDeclaration[];
    /** Stops the timers (the scheduled-publish fallback). */
    dispose(): void;
}

/**
 * The content plugin: articles and news links, categories, tags and custom taxonomies, feed importer sources, comments
 * with moderation, a public read API (JSON, RSS and Atom feeds, sitemap), the `content` terminal commands, MCP tools
 * and the Console's Content page. In memory by default; `useDatabase` keeps it in the tables of a database of the
 * databases plugin.
 *
 * @example
 * ```ts
 * mountPlugin(
 *     new QdContentBuilder()
 *         .useDatabase(databases, 'main')
 *         .publicBaseUrl('https://example.com/blog')
 *         .addSource({ id: 'ecb', name: 'ECB', feedUrl: 'https://...', requireApproval: true, terms: { currencies: ['EUR'] } })
 *         .build(),
 * );
 * ```
 */
export class QdContentBuilder {
    private store?: ContentStore;
    private readonly sources: ContentSourceInput[] = [];
    private serviceOptions: Partial<ContentServiceOptions> = {};
    private scheduler?: ContentJobScheduler;
    private consoleDir?: string | false;
    private backgroundWork = true;
    private importAtStart = false;
    private notificationsFn?: () => IQdNotifications | undefined;
    private commenterHook?: ContentCommenterHook;
    private publicOptions: { feedTitle?: string; feedDescription?: string; cacheSeconds?: number; publicApiBaseUrl?: string } = {};
    private migrationTargets: Array<{ add(source: QdMigrationSource): void }> = [];

    /** Keeps the content in an in-memory store (the default; lost on a restart). */
    useMemory(): this {
        this.store = new MemoryContentStore();
        return this;
    }

    /**
     * Keeps the content in the tables of a database of the databases plugin (`QdContent*`, migration source
     * `qd-content`, created when the plugin starts). `databases` is the plugin's result or its `QdDatabases`.
     */
    useDatabase(databases: QdDatabases | { databases: QdDatabases }, name = 'main', options: ContentTableOptions = {}): this {
        const set = 'databases' in databases && typeof (databases as { database?: unknown }).database !== 'function' ? (databases as { databases: QdDatabases }).databases : (databases as QdDatabases);
        const runner = set.database(name);
        if (!runner) throw new Error(`unknown database: ${name}`);
        // The content tables follow the database's naming unless told otherwise; the migration history is the database's own
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const store = new SqlContentStore({ connection: runner.connection, ...history, ...options, history });
        // Shown in the databases plugin as the migration source qd-content (applied already by the store)
        try {
            runner.addSource(store.migrationSource);
        } catch {
            // already added (the plugin built twice)
        }
        this.store = store;
        return this;
    }

    /** Keeps the content in a database connection directly (`postgresConnection(pool)`, `sqliteConnection(db)`, ...). */
    useConnection(connection: QdSqlConnection, options: ContentTableOptions = {}): this {
        this.store = new SqlContentStore({ connection, ...options });
        return this;
    }

    /** Uses a store of your own. */
    useStore(store: ContentStore): this {
        this.store = store;
        return this;
    }

    /** `https://example.com/blog`: an article's link in the feeds and the sitemap is this + `/` + slug. */
    publicBaseUrl(url: string): this {
        this.serviceOptions.publicBaseUrl = url;
        return this;
    }

    /** `https://api.example.com`: the feeds' `rel="self"` link is this + the endpoint's path (default: built from the request). */
    publicApiBaseUrl(url: string): this {
        this.publicOptions.publicApiBaseUrl = url;
        return this;
    }

    /** Title and description of the RSS and Atom feeds. */
    feed(title: string, description = ''): this {
        this.publicOptions.feedTitle = title;
        this.publicOptions.feedDescription = description;
        return this;
    }

    /** `Cache-Control: public, max-age=` of the public API (default 60 seconds). */
    cacheSeconds(seconds: number): this {
        this.publicOptions.cacheSeconds = seconds;
        return this;
    }

    /** A feed importer source; saved at startup (the fields set here win over the stored ones). */
    addSource(source: ContentSourceInput): this {
        this.sources.push(source);
        return this;
    }

    /** The job scheduler (the jobs plugin's `plugin.scheduler`): jobs `content-publish-scheduled` and `content-import:<id>`. */
    useJobs(scheduler: ContentJobScheduler | undefined): this {
        this.scheduler = scheduler;
        return this;
    }

    /**
     * Whether this process runs the background work (default true): the `content-import:*` and `content-publish-scheduled`
     * jobs and the scheduled-publish timer. With false another process on the same store runs them; "fetch now" of the admin API
     * still imports inline, and code sources are still saved at startup.
     */
    background(enabled = true): this {
        this.backgroundWork = enabled;
        return this;
    }

    /**
     * Whether the background process imports each enabled source once shortly after start (default false) instead of waiting a
     * full interval: with the jobs plugin the `content-import:*` jobs are registered with run-on-start, without it the first
     * run is right after startup. Only where `background` is true; dedupe by URL makes a repeated run harmless.
     */
    importOnStart(enabled = true): this {
        this.importAtStart = enabled;
        return this;
    }

    /** One callback that runs for every new imported item before it is saved: it may change its terms and categories or skip it. */
    onImport(hook: ContentImportHook | undefined): this {
        this.serviceOptions.onImport = hook;
        return this;
    }

    /**
     * Identifies the reader on the public comment routes (list, post, edit, delete, report): `{ userId, name }` of a signed-in
     * site user, or null for signed out. When set, the CLI principal is not consulted there, so site users need not be CLI users.
     */
    commenter(hook: ContentCommenterHook | undefined): this {
        this.commenterHook = hook;
        return this;
    }

    /**
     * Resolves the authors' pictures: `(userIds) => Map | Record` of user id to avatar URL, called once per list of comments (public,
     * admin) with the page's distinct author ids. Pictures are decoration: a throwing hook is logged and the comments are answered
     * without them (`authorAvatarUrl: null`).
     */
    authorAvatars(hook: ContentAuthorAvatarsHook | undefined): this {
        this.serviceOptions.authorAvatars = hook;
        return this;
    }

    /** Writes the changes to the audit log (`content.article.*`, `content.source.*`, `content.comment.*`, `content.settings.update`). */
    setAudit(audit: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>): this {
        this.serviceOptions.audit = audit;
        return this;
    }

    /** The server's notifications: a comment awaiting moderation notifies the holders of `comments:moderate`. */
    setNotifications(notifications: IQdNotifications | (() => IQdNotifications | undefined) | undefined): this {
        this.notificationsFn = typeof notifications === 'function' ? notifications : () => notifications;
        return this;
    }

    setLogger(logger: ContentServiceOptions['logger']): this {
        this.serviceOptions.logger = logger;
        return this;
    }

    /** How feeds are fetched (default `fetch`): a test's recorded feed. */
    setFetcher(fetcher: FeedFetcher): this {
        this.serviceOptions.fetcher = fetcher;
        return this;
    }

    /**
     * Lets importers fetch from loopback, private, link-local and other special addresses (default: refused, so a source
     * cannot reach the server's own network). For tests and a development feed on localhost.
     */
    allowPrivateFeedHosts(allow = true): this {
        this.serviceOptions.allowPrivateFeedHosts = allow;
        return this;
    }

    /** The time one feed download (connect, headers and body together) may take, in milliseconds (default 20000). */
    importTimeoutMs(ms: number): this {
        this.serviceOptions.importTimeoutMs = ms;
        return this;
    }

    /** The largest feed an importer reads, in bytes (default 8 MB). */
    maxFeedBytes(bytes: number): this {
        this.serviceOptions.maxFeedBytes = bytes;
        return this;
    }

    /** The clock (tests). */
    setClock(now: () => Date): this {
        this.serviceOptions.now = now;
        return this;
    }

    /** Where the Console's content page is; by default the copy next to the plugin, else the installed package. `false` leaves it out. */
    setConsoleDir(dir: string | false): this {
        this.consoleDir = dir;
        return this;
    }

    build(): QdContentPluginResult {
        const baseStore = this.store ?? new MemoryContentStore();
        const notifications = this.notificationsFn;
        let bus: IQdEventBus | undefined;
        let cache: IQdCache | undefined;
        // Cached public answers are dropped where the content changes, in the store's write path (imports and comments write no audit entry): this copy
        // drops them before the write is reported done, and the event tells the other copies (contract 22)
        const WRITES = new Set(['saveArticle', 'deleteArticle', 'saveCategory', 'deleteCategory', 'saveSource', 'deleteSource', 'saveComment', 'setCommentStatus', 'refreshCommentCount', 'addReport', 'setSettings']);
        const store: ContentStore = new Proxy(baseStore, {
            get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                if (typeof prop !== 'string' || !WRITES.has(prop) || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
                return async (...args: unknown[]) => {
                    const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
                    await cache?.deleteByTag('content:articles').catch(() => undefined);
                    void bus?.publish(CONTENT_CHANGED_EVENT, { kind: 'content', action: prop })?.catch?.(() => undefined);
                    void bus?.publish(SITE_DATA_CHANGED, { source: 'content', collection: 'articles' })?.catch?.(() => undefined);
                    return result;
                };
            },
        });
        const service = new ContentService({
            version: contentInstalledPlugin.version ?? '1.0.0',
            ...this.serviceOptions,
            changed: async (event, properties) => {
                const [, kind = 'content', action = event] = event.split('.');
                // This copy drops its answers before the change is reported done; the event tells the other copies
                await cache?.deleteByTag('content:articles').catch(() => undefined);
                void bus?.publish(CONTENT_CHANGED_EVENT, { kind, action, ...(typeof properties?.slug === 'string' ? { slug: properties.slug } : {}) })?.catch?.(() => undefined);
                // Sites that show articles drop the rows they kept (the site plugin declares this event)
                void bus?.publish(SITE_DATA_CHANGED, { source: 'content', collection: 'articles' })?.catch?.(() => undefined);
            },
            store,
            ...(notifications ? { notifications } : {}),
        });
        const scheduler = this.backgroundWork ? this.scheduler : undefined;
        const registered = new Map<string, { minutes: number; enabled: boolean }>();
        const warn = (what: string, err: unknown) => this.serviceOptions.logger?.warn(`content: ${what} failed: ${String(err)}`);
        // A disabled source's job is paused (not scheduled), and resumed when the source is enabled again
        const syncPause = (id: string, enabled: boolean) => {
            const op = enabled ? scheduler?.resumeAsync : scheduler?.pauseAsync;
            // Already in that state is not an error
            op?.call(scheduler, id).catch((err: { code?: string }) => {
                if (err?.code !== 'JOB_NOT_PAUSED' && err?.code !== 'JOB_ALREADY_PAUSED') warn(`${enabled ? 'resuming' : 'pausing'} job ${id}`, err);
            });
        };
        const registerImportJob = (source: SourceRecord) => {
            if (!scheduler) return;
            const id = importJobId(source.id);
            const interval = `${source.intervalMinutes}m`;
            const known = registered.get(id);
            if (known) {
                if (known.minutes !== source.intervalMinutes) scheduler.updateOptionsAsync?.(id, { interval }).catch((err) => warn(`updating job ${id}`, err));
                if (known.enabled !== source.enabled) syncPause(id, source.enabled);
                registered.set(id, { minutes: source.intervalMinutes, enabled: source.enabled });
                return;
            }
            registered.set(id, { minutes: source.intervalMinutes, enabled: source.enabled });
            try {
                scheduler.register(
                    {
                        async executeAsync(context) {
                            const result = await service.runScheduledImport(source.id);
                            Object.assign(context.properties, { fetched: result.fetched, added: result.added, skipped: result.skipped });
                            context.logger.info(`Fetched ${result.fetched} item(s): ${result.added} added, ${result.skipped} skipped`);
                            if (result.error) throw new Error(result.error);
                        },
                    },
                    { id, name: `Content: import ${source.name || source.id}`, description: `Imports the items of the feed of source ${source.id} as news links`, group: 'content', tags: ['content', 'import'], interval, maxRetries: 0, ...(this.importAtStart ? { runOnStart: true } : {}) },
                );
                if (!source.enabled) syncPause(id, false);
            } catch (err) {
                registered.delete(id);
                warn(`registering job ${id}`, err);
            }
        };
        service.sourceRemoved = (sourceId) => {
            const id = importJobId(sourceId);
            if (registered.delete(id)) scheduler?.unregister?.(id);
        };
        service.sourceChanged = registerImportJob;

        let timer: NodeJS.Timeout | undefined;
        if (scheduler) {
            try {
                scheduler.register(
                    {
                        async executeAsync(context) {
                            const published = await service.publishDue();
                            context.properties.published = published;
                            if (published === 0) context.discard();
                        },
                    },
                    { id: PUBLISH_JOB_ID, name: 'Content: publish scheduled articles', description: 'Publishes the scheduled articles whose time has come', group: 'content', tags: ['content'], interval: '1m', maxRetries: 0 },
                );
            } catch (err) {
                this.serviceOptions.logger?.warn(`content: registering job ${PUBLISH_JOB_ID} failed: ${String(err)}`);
            }
        } else if (this.backgroundWork) {
            // Without the jobs plugin a timer publishes the scheduled articles
            timer = setInterval(() => {
                service.publishDue().catch((err) => this.serviceOptions.logger?.warn(`content: publishing scheduled articles failed: ${String(err)}`));
            }, 60_000);
            timer.unref();
        }

        const ready = (async () => {
            await store.ready;
            await service.upsertCodeSources(this.sources);
            const sources = await store.listSources();
            for (const source of sources) registerImportJob(source);
            if (this.importAtStart && this.backgroundWork && !scheduler) {
                // No jobs plugin: the first import of each enabled source runs right after start
                for (const source of sources.filter((x) => x.enabled)) {
                    service.runScheduledImport(source.id).catch((err) => warn(`importing source ${source.id} at start`, err));
                }
            }
        })();
        ready.catch((err) => this.serviceOptions.logger?.warn(`content: startup failed: ${String(err)}`));

        const page = contentConsolePage(this.consoleDir);
        const publicRouter = createPublicContentController(service, {
            publicBaseUrl: this.serviceOptions.publicBaseUrl,
            publicApiBaseUrl: this.publicOptions.publicApiBaseUrl,
            feedTitle: this.publicOptions.feedTitle ?? 'Articles',
            feedDescription: this.publicOptions.feedDescription ?? '',
            cacheSeconds: this.publicOptions.cacheSeconds ?? 60,
            commenter: this.commenterHook,
            logger: this.serviceOptions.logger,
            cache: () => cache,
        });
        return {
            prefix: CONTENT_PREFIX,
            router: createContentController(service),
            routePermissions: [
                { path: CONTENT_PREFIX, read: 'content:read', write: 'content:write' },
                { path: `${CONTENT_PREFIX}/sources`, read: 'content:sources', write: 'content:sources' },
                { path: `${CONTENT_PREFIX}/comments`, read: 'comments:moderate', write: 'comments:moderate' },
                { path: `${CONTENT_PREFIX}/settings`, read: 'content:admin', write: 'content:admin' },
            ],
            assetRoutes: [{ prefix: CONTENT_PUBLIC_PREFIX, handler: publicRouter }],
            publicRoutes: [`GET ${CONTENT_PUBLIC_PREFIX}/*`],
            module: {
                name: 'content',
                version: contentInstalledPlugin.version ?? '1.0.0',
                description: 'Content: articles, news links, feed sources and comment moderation',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '📰',
                processors: [new CliContentCommandProcessor(service)],
            },
            permissions: CONTENT_PERMISSION_ENTRIES,
            installedPlugin: contentInstalledPlugin,
            consolePages: page ? [page] : [],
            mcpProviders: [new ContentMcpToolProvider(service)],
            shared: [{ name: 'site.sources:content', value: createContentSiteSource(service) }],
            service,
            store,
            ready,
            setEventBus: (eventBus) => {
                bus = eventBus;
            },
            setCache: (c) => {
                cache = c;
                // Any change drops every cached public answer (they all carry the tag `content:articles`)
                c.invalidateOn(CONTENT_CHANGED_EVENT, () => ['content:articles'], { title: 'Drops the cached public answers' });
            },
            events: [{ type: CONTENT_CHANGED_EVENT, description: 'Content changed (an article, category or comment): cached public answers are dropped', group: 'Content', audience: 'internal', triggers: false, sample: { kind: 'article', action: 'publish', slug: 'hello' }, schema: eventFields({ kind: 'string', action: 'string', slug: 'string' }) }],
            dispose: () => {
                if (timer) clearInterval(timer);
            },
        };
    }
}
