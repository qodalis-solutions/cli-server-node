import type { Router, RequestHandler, Request, Response } from 'express';
import type { IQdPluginServices, AuditEntry, QdEventDeclaration, QdConsoleModulePage, QdInstalledPlugin, IQdEventBus, ICliModule, IQdNotifications, IQdJob, QdJobOptions } from '@qodalis/server-abstractions';
import { SITE_DATA_CHANGED_EVENT, eventFields, registerPluginHealth, type FlowStepType, type QdPluginHealthHandle } from '@qodalis/server-abstractions';
import type { QdDatabases, QdMigrationSource, QdSqlConnection } from '@qodalis/server-plugin-databases';
import { CliSiteCommandProcessor } from './commands';
import { SITE_PERMISSION_ENTRIES, SITE_PREFIX, createSiteController } from './controller';
import { siteConsolePage } from './console-page';
import type { SiteFiles } from './media-files';
import { registerSiteUsageProvider } from './media-usage';
import { SiteMcpToolProvider } from './mcp';
import { MemorySiteStore } from './memory-store';
import { explorerOf, sourcesOf } from './data';
import { SITE_PUBLIC_PREFIX, SitePermissions } from './model';
import { siteInstalledPlugin } from './package-info';
import { createPublicSiteController } from './public-controller';
import { createSiteGate } from './isolation';
import { createSiteHandler, siteNotFoundOwner } from './serve';
import { createSiteFlowSteps } from './flow-steps';
import { SiteService, type SiteServiceOptions } from './service';
import type { PluginStoreApi } from './theme-store';
import { defaultBundledThemesDir } from './themes';
import { SqlSiteStore, type SiteTableOptions } from './sql-store';
import type { SiteStore } from './store';

export { SITE_PREFIX, SITE_PUBLIC_PREFIX, SITE_PERMISSION_ENTRIES };

/** The job scheduler the plugin registers its job on (the jobs plugin's `QdJobScheduler`, structurally). */
export interface SiteJobScheduler {
    register(job: IQdJob, options: QdJobOptions): string;
}

export const PURGE_JOB_ID = 'site-purge-submissions';
export const SITE_CHANGED_EVENT = 'site:changed';

/**
 * The kind and action of a `site:changed` event from the name of an audit entry: `site.<kind>.<action>` is kind `<kind>`, action `<action>` (`site.page.update` -> page, update);
 * `site.<action>` (`site.publish`) is kind `site`, action `<action>` (site, publish). Anything else: kind `site`, the whole name as the action.
 */
export function changeOf(event: string): { kind: string; action: string } {
    const parts = event.split('.');
    if (parts[0] !== 'site' || parts.length < 2) return { kind: 'site', action: event };
    if (parts.length === 2) return { kind: 'site', action: parts[1] };
    return { kind: parts[1], action: parts.slice(2).join('.') };
}
export const SITE_PUBLISHED_EVENT = 'site:published';
export const SITE_FORM_SUBMITTED_EVENT = 'site:form-submitted';
import { SITE_ACTION_PRESSED_EVENT } from './actions';
export { SITE_ACTION_PRESSED_EVENT };
export const SITE_SUBMISSION_STATUS_EVENT = 'site:submission-status-changed';
export const SITE_PAGE_UNPUBLISHED_EVENT = 'site:page-unpublished';
export const SITE_PUBLISH_FAILED_EVENT = 'site:publish-failed';
export const SITE_MEDIA_ADDED_EVENT = 'site:media-added';
export const SITE_PAGE_NOT_FOUND_EVENT = 'site:page-not-found';
export const SITE_PAGE_SAVED_EVENT = 'site:page-saved';
export const SITE_PAGE_PUBLISHED_EVENT = 'site:page-published';
export const SITE_THEME_APPLIED_EVENT = 'site:theme-applied';
export const SITE_THEME_INSTALLED_EVENT = 'site:theme-installed';
export const SITE_THEME_REMOVED_EVENT = 'site:theme-removed';
export const SITE_ADDRESS_CHANGED_EVENT = 'site:address-changed';

export interface QdSitePluginResult {
    /** The admin API (`/api/v1/qd/site`). */
    prefix: typeof SITE_PREFIX;
    router: Router;
    /** Every route needs `site:read` on a protected server; the service checks the finer permission of each action. */
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The public routes (`/api/qd/site/public`: uploads and form posts), served without sign-in. */
    assetRoutes: Array<{ prefix: string; handler: Router }>;
    /** `GET /api/qd/site/public/*` is open on a protected server (the form post is open as any method under an asset route). */
    publicRoutes: string[];
    /** The handler at the server's root that serves the published sites (by host name and path). */
    rootHandler: RequestHandler;
    /** Asked before every other route and every WebSocket upgrade of the server: the hosts of a site with `isolateHost` answer only that site. */
    requestGate: { http: RequestHandler; upgrade: (req: import('http').IncomingMessage) => Promise<boolean> };
    /** The `site` terminal commands. */
    module: ICliModule;
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: QdInstalledPlugin;
    /** The Site page of the Qodalis Console (`/qd/modules/site`), when its build is there. */
    consolePages: QdConsoleModulePage[];
    /** The `site_*` MCP tools. */
    mcpProviders: SiteMcpToolProvider[];
    /** Shared with other plugins: `site.blocks` only (never the whole service). */
    shared: Array<{ name: string; value: unknown }>;
    /** The steps `site.publish`, `site.page.unpublish`, `site.rebuild` and `site.submission.mark` for the flows plugin (the server shares them as `flows.steps:site`). */
    flowSteps: { plugin: 'site'; steps: FlowStepType[] };
    service: SiteService;
    store: SiteStore;
    /** Resolves once the store is ready; rejects when the schema fails. */
    ready: Promise<void>;
    /** Resolves once the bundled themes are installed (never rejects). */
    themesReady: Promise<void>;
    setEventBus(eventBus: IQdEventBus): void;
    /** Receives the server's plugin services when mounted (the host check of the address check). */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** `site:changed` (internal), `site:published` and `site:form-submitted` (flow triggers). */
    events: QdEventDeclaration[];
    /** Stops the timer (the purge fallback). */
    dispose(): void;
}

/**
 * The site plugin: several sites, a page tree of blocks, drafts and publishing, revisions, site versions with rollback, redirects, menus, forms, uploads, sitemap and
 * robots, zip export; the Console's Site page, the `site` terminal commands and MCP tools; and the published sites, served at the server's root by host name or path.
 * Rendering is done by `@qodalis/site-engine`. In memory by default; `useDatabase` keeps it in the tables of a database of the databases plugin.
 *
 * @example
 * ```ts
 * mountPlugin(new QdSiteBuilder().useDatabase(databases, 'main').useServices(services).build());
 * ```
 */
export class QdSiteBuilder {
    private store?: SiteStore;
    private serviceOptions: Partial<SiteServiceOptions> = {};
    private scheduler?: SiteJobScheduler;
    private consoleDir?: string | false;
    private bundledThemesDir?: string | false;
    private filesLookup: () => SiteFiles | undefined = () => undefined;
    private filesGiven = false;
    private backgroundWork = true;
    private notificationsFn?: () => IQdNotifications | undefined;

    /** Keeps the sites in an in-memory store (the default; lost on a restart, uploads included). */
    useMemory(): this {
        this.store = new MemorySiteStore();
        return this;
    }

    /** Keeps the sites in the tables of a database of the databases plugin (`QdSite*`, migration source `qd-site`, created when the plugin starts). */
    useDatabase(databases: QdDatabases | { databases: QdDatabases }, name = 'main', options: SiteTableOptions = {}): this {
        const set = 'databases' in databases && typeof (databases as { database?: unknown }).database !== 'function' ? (databases as { databases: QdDatabases }).databases : (databases as QdDatabases);
        const runner = set.database(name);
        if (!runner) throw new Error(`unknown database: ${name}`);
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const store = new SqlSiteStore({ connection: runner.connection, ...history, ...options, history });
        try {
            (runner as unknown as { addSource(source: QdMigrationSource): void }).addSource(store.migrationSource);
        } catch {
            // already added (the plugin built twice)
        }
        this.store = store;
        return this;
    }

    /** Keeps the sites in a database connection directly (`postgresConnection(pool)`, `sqliteConnection(db)`, ...). */
    useConnection(connection: QdSqlConnection, options: SiteTableOptions = {}): this {
        this.store = new SqlSiteStore({ connection, ...options });
        return this;
    }

    /** Uses a store of your own. */
    useStore(store: SiteStore): this {
        this.store = store;
        return this;
    }

    /**
     * The file service of the filesystem plugin (`filesystem.files`), looked up on every use: the media of a site are files of Files. `useServices` sets it from the server's
     * plugin services; tests and hosts without them give it here.
     */
    useFiles(files: SiteFiles | (() => SiteFiles | undefined)): this {
        this.filesLookup = typeof files === 'function' ? files : () => files;
        this.filesGiven = true;
        return this;
    }

    /** The largest upload in megabytes (default 10). */
    maxUploadMb(mb: number): this {
        this.serviceOptions.maxUploadMb = mb;
        return this;
    }

    /** Whether the scripts of installed themes run on the sites: `allow` (default), `official` (only bundled and Plugin store themes) or `deny`. Without them the pages are built without the scripts and the install says so. */
    /** Where the block packs the administrator switched off are kept (the setting `disabledBlockPacks`); without it they are kept in memory. */
    blockPackSettings(settings: { disabled(): string[]; save(ids: string[]): Promise<void> | void }): this {
        this.serviceOptions.blockPacks = settings;
        return this;
    }

    /** The shortest time between two builds of a site for text changes, in seconds (default 10; 0: every change builds, for tests). */
    textRebuildSeconds(seconds: number): this {
        this.serviceOptions.textRebuildSeconds = seconds;
        return this;
    }

    themeScripts(mode: 'allow' | 'official' | 'deny'): this {
        this.serviceOptions.themeScripts = mode;
        return this;
    }

    /** `Cache-Control: public, max-age=` of the served pages (default 60 seconds). */
    cacheSeconds(seconds: number): this {
        this.serviceOptions.cacheSeconds = seconds;
        return this;
    }

    /** The most form posts per hour from one address to one form (default 10). */
    /** The most form posts per hour to one form from everyone (default 200). */
    submissionsPerFormPerHour(count: number): this {
        this.serviceOptions.submissionsPerFormPerHour = count;
        return this;
    }

    submissionsPerHour(count: number): this {
        this.serviceOptions.submissionsPerHour = count;
        return this;
    }

    /** The versions kept per site, newest first (default 20; the active one is never deleted). */
    keepVersions(count: number): this {
        this.serviceOptions.keepVersions = count;
        return this;
    }

    /** The most rows fetched of a collection of a data source (default 1000, at most 5000). */
    dataMaxRows(count: number): this {
        this.serviceOptions.dataMaxRows = count;
        return this;
    }

    /** How long the rows of a collection are kept per process (default 30 seconds; 0: not at all). */
    dataCacheSeconds(seconds: number): this {
        this.serviceOptions.dataCacheSeconds = seconds;
        return this;
    }

    /** The server's plugin services: where the data sources other plugins share (`site.sources:<id>`) and the data explorer are found, on every use. */
    useServices(services: IQdPluginServices | undefined): this {
        if (!this.filesGiven) this.filesLookup = () => services?.get<SiteFiles>('filesystem.files');
        this.serviceOptions.sources = sourcesOf(services);
        this.serviceOptions.explorer = explorerOf(services);
        this.serviceOptions.serverSegments = () => services?.get<{ segments(): string[] }>('server.mounts')?.segments();
        this.serviceOptions.hostCheck = () => services?.get<{ enforcing: boolean; knows(host: string): boolean }>('server.hosts');
        this.serviceOptions.rootCheck = () => services?.get<{ consoleRedirect?: () => boolean }>('server.root');
        this.serviceOptions.flows = () => services?.get<NonNullable<ReturnType<NonNullable<SiteServiceOptions['flows']>>>>('flows');
        this.serviceOptions.tasks = () => services?.get<NonNullable<ReturnType<NonNullable<SiteServiceOptions['tasks']>>>>('tasks');
        this.serviceOptions.errorPages = () => services?.get<NonNullable<ReturnType<NonNullable<SiteServiceOptions['errorPages']>>>>('server.errorPages');
        return this;
    }

    /** `server` (default): this server renders, `POST /publish` works. `client`: the Console builds and uploads (`/bundle` and `/versions`), `/publish` answers 409 `render_on_client`. */
    render(mode: 'server' | 'client'): this {
        this.serviceOptions.render = mode;
        return this;
    }

    /** The job scheduler (the jobs plugin's `plugin.scheduler`): the job `site-purge-submissions`. */
    useJobs(scheduler: SiteJobScheduler | undefined): this {
        this.scheduler = scheduler;
        return this;
    }

    /** Whether this process runs the purge of old submissions (default true). */
    background(enabled = true): this {
        this.backgroundWork = enabled;
        return this;
    }

    /** Writes the changes to the audit log (`site.site.*`, `site.page.*`, `site.publish`, ...). */
    setAudit(audit: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>): this {
        this.serviceOptions.audit = audit;
        return this;
    }

    /** The server's notifications: a stored submission of a form with `notify` notifies the holders of `site:forms`. */
    setNotifications(notifications: IQdNotifications | (() => IQdNotifications | undefined) | undefined): this {
        this.notificationsFn = typeof notifications === 'function' ? notifications : () => notifications;
        return this;
    }

    setLogger(logger: SiteServiceOptions['logger']): this {
        this.serviceOptions.logger = logger;
        return this;
    }

    /** The clock (tests). */
    setClock(now: () => Date): this {
        this.serviceOptions.now = now;
        return this;
    }

    /**
     * Where the packed bundled themes are (`<id>-<version>.zip`, made by `npm run pack-themes`); by default the folder next to the plugin. `false` installs none.
     * They are installed on start when the server has none or an older version.
     */
    setBundledThemesDir(dir: string | false): this {
        this.bundledThemesDir = dir;
        return this;
    }

    /** Where the Console's site page is; by default the copy next to the plugin, else the installed package. `false` leaves it out. */
    setConsoleDir(dir: string | false): this {
        this.consoleDir = dir;
        return this;
    }

    build(): QdSitePluginResult {
        const store = this.store ?? new MemorySiteStore();
        let bus: IQdEventBus | undefined;
        const warn = (what: string, err: unknown) => this.serviceOptions.logger?.warn(`site: ${what} failed: ${String(err)}`);
        const publish = async (type: string, data: Record<string, unknown>, chain?: { hops: number; correlationId?: string }) => {
            await bus?.publish(type, data, undefined, chain);
        };
        const service = new SiteService({
            version: siteInstalledPlugin.version ?? '1.0.0',
            ...this.serviceOptions,
            store,
            files: () => this.filesLookup(),
            notifications: this.notificationsFn,
            // The routing table of this copy is dropped by the service before the change is reported done; the event tells the other copies
            changed: async (event, properties) => {
                const { kind, action } = changeOf(event);
                void bus?.publish(SITE_CHANGED_EVENT, { kind, action, siteId: String(properties?.siteId ?? '') })?.catch?.(() => undefined);
            },
            publishEvent: publish,
        });

        // Where the files of Files are used, and the follow-up of moves, renames and overwrites
        const unregisterUsage = registerSiteUsageProvider(service, (m) => this.serviceOptions.logger?.warn(m));

        const scheduler = this.backgroundWork ? this.scheduler : undefined;
        let timer: NodeJS.Timeout | undefined;
        if (scheduler) {
            try {
                scheduler.register(
                    {
                        async executeAsync(context) {
                            const removed = await service.purgeSubmissions();
                            context.properties.removed = removed;
                            if (removed === 0) context.discard();
                        },
                    },
                    { id: PURGE_JOB_ID, name: 'Site: purge old submissions', description: 'Removes the form submissions older than the retention of their form', group: 'site', tags: ['site'], interval: '1h', maxRetries: 0 },
                );
            } catch (err) {
                warn(`registering job ${PURGE_JOB_ID}`, err);
            }
        } else if (this.backgroundWork) {
            timer = setInterval(() => service.purgeSubmissions().catch((err) => warn('purging submissions', err)), 3_600_000);
            timer.unref();
        }

        // A bundled theme that cannot be installed is an error in the log and an entry in the health list (`site`); the handle exists once the server hands its services over
        let health: QdPluginHealthHandle | undefined;
        let bundledFailure: string | undefined;
        let isolationFailure: string | undefined;
        const report = (): void => {
            const problems = [bundledFailure, isolationFailure].filter((x): x is string => !!x);
            if (problems.length) health?.failing(problems.join('; '));
            else health?.ok();
        };
        service.options.isolationHealth = (problem) => {
            isolationFailure = problem;
            report();
        };
        const bundledProblem = (message: string): void => {
            bundledFailure = message;
            health?.failing(message);
        };
        const ready = store.ready;
        ready.catch((err) => warn('startup', err));
        // The bundled themes are installed once the store is ready; reads of themes wait for it, the server does not
        const themesReady = service.themes.startBundled(this.bundledThemesDir === false ? undefined : (this.bundledThemesDir ?? defaultBundledThemesDir(__dirname)), ready, (m) => this.serviceOptions.logger?.warn(m), (m) => bundledProblem(m));
        // store trust is checked on a timer (and once at start), not only when someone lists themes
        if (this.backgroundWork) service.themeStore.start(themesReady);
        const page = siteConsolePage(this.consoleDir);
        return {
            prefix: SITE_PREFIX,
            router: createSiteController(service),
            routePermissions: [{ path: SITE_PREFIX, read: SitePermissions.Read, write: SitePermissions.Read }],
            assetRoutes: [{ prefix: SITE_PUBLIC_PREFIX, handler: createPublicSiteController(service) }],
            publicRoutes: [`GET ${SITE_PUBLIC_PREFIX}/*`],
            rootHandler: createSiteHandler(service),
            requestGate: createSiteGate(service),
            module: {
                name: 'site',
                version: siteInstalledPlugin.version ?? '1.0.0',
                description: 'Site builder: sites, pages, publishing, versions, redirects, forms and uploads',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '🌐',
                processors: [new CliSiteCommandProcessor(service)],
            },
            permissions: SITE_PERMISSION_ENTRIES,
            installedPlugin: siteInstalledPlugin,
            consolePages: page ? [page] : [],
            mcpProviders: [new SiteMcpToolProvider(service)],
            shared: [{ name: 'site.blocks', value: service.blocks }],
            // The steps for the flows plugin (the server shares them as `flows.steps:site`); nothing reads them without it
            flowSteps: { plugin: 'site', steps: createSiteFlowSteps(service, { scopeOf: async (flowId, version) => (service.options.flows?.() as { scopeOf?: (id: string, v?: number) => Promise<{ plugin: string; id: string } | null> } | undefined)?.scopeOf?.(flowId, version) ?? null }) },
            service,
            store,
            ready,
            themesReady,
            // The server hands its services over when the plugin is mounted: the host check of the address check comes from them
            setServices: (services) => {
                health?.unregister();
                health = registerPluginHealth(services, 'site', 'Site builder', 'The bundled themes');
                if (bundledFailure) health.failing(bundledFailure);
                else void themesReady.then(() => (bundledFailure ? health?.failing(bundledFailure) : health?.ok()));
                // The file service of the filesystem plugin, unless the host gave one with `useFiles`
                if (!this.filesGiven) this.filesLookup = () => services.get<SiteFiles>('filesystem.files');
                service.options.pluginStore = () => services.get<PluginStoreApi>('plugin-store');
                service.options.plugins = () => services.get<{ capabilitiesOf(plugin: string): string[] | undefined }>('server.plugins');
                service.options.hostCheck = () => services.get<{ enforcing: boolean; knows(host: string): boolean }>('server.hosts');
                service.options.rootCheck = () => services.get<{ consoleRedirect?: () => boolean }>('server.root');
                service.options.serverSegments = () => services.get<{ segments(): string[] }>('server.mounts')?.segments();
                // A live site at the root wins over the Console redirect of `/` (whatever the order the plugins are mounted in)
                services.get<{ owners: Array<(req: Request) => Promise<boolean>> }>('server.root')?.owners.push((req) => service.servesRoot(req.hostname || String(req.headers.host ?? '')));
                // Maintenance, and the root site's own 404 for what no route serves (the server runs its not-found owners after every route)
                service.options.flows = () => services.get<NonNullable<ReturnType<NonNullable<typeof service.options.flows>>>>('flows');
                service.options.tasks = () => services.get<NonNullable<ReturnType<NonNullable<typeof service.options.tasks>>>>('tasks');
                service.options.errorPages = () => services.get<NonNullable<ReturnType<NonNullable<typeof service.options.errorPages>>>>('server.errorPages');
                services.get<{ notFound: Array<(req: Request, res: Response) => Promise<boolean>> }>('server.errorPages')?.notFound.push(siteNotFoundOwner(service));
            },
            setEventBus: (eventBus) => {
                bus = eventBus;
                // Another copy of the server changed something: the routing table is read again
                eventBus.subscribe(SITE_CHANGED_EVENT, () => service.invalidateRouting());
                // A source (this plugin on another copy, the content plugin, ...) changed rows: the cached rows are dropped
                eventBus.subscribe(SITE_DATA_CHANGED_EVENT, (event) => {
                    const d = ((event as { data?: unknown })?.data ?? event) as { source?: unknown; collection?: unknown };
                    if (typeof d?.source === 'string') service.data.invalidate(d.source, typeof d.collection === 'string' ? d.collection : undefined);
                    else service.data.invalidate();
                });
            },
            events: [
                { type: SITE_CHANGED_EVENT, description: 'A site changed (a page, a menu, a publish, ...): every copy of the server reads its routing table again', group: 'Site', audience: 'internal', triggers: false, sample: { kind: 'page', action: 'update', siteId: '01H...' }, schema: eventFields({ kind: 'string', action: 'string', siteId: 'string' }) },
                { type: SITE_DATA_CHANGED_EVENT, description: 'Rows of a data source changed (a data set, approved submissions, articles, ...): every copy of the server drops the rows it kept', group: 'Site', audience: 'internal', triggers: false, publishable: true, sample: { source: 'content', collection: 'articles' }, schema: eventFields({ source: 'string', collection: 'string' }) },
                { type: SITE_PUBLISHED_EVENT, description: 'A site was published: a new version is live', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', versionId: '01H...', number: 3, note: '' }, schema: eventFields({ siteId: 'string', siteName: 'string', cause: { type: 'string', description: 'person, flow (a step of a flow caused it) or auto (the server built the site again, after a text change)' }, versionId: 'string', number: 'integer', note: 'string' }) },
                { type: SITE_ACTION_PRESSED_EVENT, description: 'A visitor pressed a button of a site that starts a flow (a flow starts from it with the site and the action as filters). The page (pageId, pagePath, pageTitle) comes from the request of the visitor and may be forged: a flow must not trust it for anything that matters', group: 'Site', audience: { permission: SitePermissions.Edit }, sample: { siteId: '01H...', siteName: 'Company', actionId: 'callback', actionName: 'Request a callback', pageId: '01H...', pagePath: '/pricing', input: {}, fields: { plan: 'pro' }, visitor: { addressHash: 'a1b2…', userAgent: 'Mozilla/5.0', language: 'en' } }, schema: eventFields({ siteId: 'string', siteName: 'string', actionId: 'string', actionName: 'string', pageId: { type: 'string', description: 'The page the button was on (empty when unknown)' }, pagePath: 'string', pageTitle: 'string', input: { type: 'object', description: 'The fixed values the action hands to the flow' }, fields: { type: 'object', description: 'The values the visitor sent, by field name, checked against the action\'s field list' }, visitor: { type: 'object', description: 'addressHash (a salted hash, never the address), userAgent, language' }, test: { type: 'boolean', description: 'A test run started from the Console' } }) },
                { type: SITE_FORM_SUBMITTED_EVENT, description: 'A visitor submitted a form of a site (spam is not reported)', group: 'Site', audience: { permission: SitePermissions.Forms }, sample: { siteId: '01H...', siteName: 'Company', formId: '01H...', formName: 'Contact', submissionId: '01H...', data: { email: 'ana@example.com' }, pagePath: '/contact' }, schema: eventFields({ siteId: 'string', siteName: 'string', formId: 'string', formName: 'string', submissionId: 'string', data: { type: 'object', description: 'The values the visitor sent, by field name' }, pagePath: { type: 'string', description: 'The page the form was on' } }) },
                { type: SITE_SUBMISSION_STATUS_EVENT, description: 'The status of a form submission changed (a person or a flow approved, rejected, marked it)', group: 'Site', audience: { permission: SitePermissions.Forms }, sample: { siteId: '01H...', siteName: 'Company', formId: '01H...', formName: 'Guestbook', submissionId: '01H...', status: 'approved', previousStatus: 'new' }, schema: eventFields({ siteId: 'string', siteName: 'string', formId: 'string', formName: 'string', submissionId: 'string', status: { type: 'string', description: 'new, read, approved, rejected, spam or done' }, previousStatus: 'string' }) },
                { type: SITE_PAGE_UNPUBLISHED_EVENT, description: 'A page was taken offline with a publish of its site', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', pageId: '01H...', title: 'Old offer', path: '/offer', versionId: '01H...' }, schema: eventFields({ siteId: 'string', siteName: 'string', pageId: 'string', title: 'string', path: 'string', versionId: 'string' }) },
                { type: SITE_PUBLISH_FAILED_EVENT, description: 'A publish of a site did not work (the build or the commit failed); nothing went live', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', error: 'the home page must be published', code: 'home_not_published' }, schema: eventFields({ siteId: 'string', siteName: 'string', error: 'string', code: 'string' }) },
                { type: SITE_MEDIA_ADDED_EVENT, description: 'A file was added to the media of a site (an upload or a link to a file of Files)', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', mediaId: '01H...', path: '/data/site-media/logo.png', name: 'logo.png', contentType: 'image/png', how: 'upload' }, schema: eventFields({ siteId: 'string', siteName: 'string', mediaId: 'string', path: 'string', name: 'string', contentType: 'string', how: { type: 'string', description: 'upload or link' } }) },
                { type: SITE_PAGE_NOT_FOUND_EVENT, description: 'A visitor asked a live site for an address it does not have (sampled: the same address at most once a minute, ten a minute per site; files with an extension are not reported)', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', path: '/old-page', referrer: 'https://example.com/' }, schema: eventFields({ siteId: 'string', siteName: 'string', path: 'string', referrer: 'string' }) },
                { type: SITE_PAGE_SAVED_EVENT, description: 'A page of a site was created, saved, restored or duplicated (`action`: create, update, restore or duplicate; a draft: it is not live until published)', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', pageId: '01H...', title: 'About', slug: 'about', revision: 4, action: 'update' }, schema: eventFields({ siteId: 'string', siteName: 'string', pageId: 'string', title: 'string', slug: 'string', revision: 'integer', action: { type: 'string', description: 'create, update or restore' } }) },
                { type: SITE_PAGE_PUBLISHED_EVENT, description: 'A page went live with a publish of its site', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', pageId: '01H...', title: 'About', path: '/about', revision: 4, versionId: '01H...' }, schema: eventFields({ siteId: 'string', siteName: 'string', pageId: 'string', title: 'string', path: 'string', revision: 'integer', versionId: 'string' }) },
                { type: SITE_THEME_APPLIED_EVENT, description: 'The look (theme) of a site was changed: a theme applied or taken back, the theme tokens edited, or a site made from a theme (nothing is published)', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', themeId: 'harbor', themeVersion: '3.1.1', scheme: 'pine', change: 'apply' }, schema: eventFields({ siteId: 'string', siteName: 'string', themeId: { type: 'string', description: 'The theme the site is on now; base is the built-in look' }, themeVersion: { type: 'string', description: 'Its version; null for base' }, scheme: { type: 'string', description: 'The colour scheme chosen; null when none' }, change: { type: 'string', description: 'apply, restore, create (a site made from a theme) or tokens (the theme form was edited)' } }) },
                { type: SITE_THEME_INSTALLED_EVENT, description: 'A theme was installed or updated on the server (an upload, an export of a site, the Plugin store)', group: 'Site', audience: { permission: SitePermissions.Themes }, sample: { themeId: 'harbor', name: 'Harbor', version: '3.1.1', source: 'upload', updated: false }, schema: eventFields({ themeId: 'string', name: 'string', version: 'string', source: { type: 'string', description: 'bundled, store, upload or export' }, updated: { type: 'boolean', description: 'An earlier version was replaced' }, previousVersion: 'string' }) },
                { type: SITE_THEME_REMOVED_EVENT, description: 'A theme was removed from the server', group: 'Site', audience: { permission: SitePermissions.Themes }, sample: { themeId: 'harbor', name: 'Harbor', version: '3.1.1', source: 'upload' }, schema: eventFields({ themeId: 'string', name: 'string', version: 'string', source: 'string' }) },
                { type: SITE_ADDRESS_CHANGED_EVENT, description: 'The address of a site (its path or hosts) was changed', group: 'Site', audience: { permission: SitePermissions.Read }, sample: { siteId: '01H...', siteName: 'Company', pathPrefix: '/shop', hosts: [], previousPathPrefix: '', previousHosts: [], rebuilt: true }, schema: eventFields({ siteId: 'string', siteName: 'string', pathPrefix: 'string', hosts: 'array', previousPathPrefix: 'string', previousHosts: 'array', rebuilt: { type: 'boolean', description: 'A live site was built again for the new address' } }) },
            ],
            dispose: () => {
                health?.unregister();
                health = undefined;
                service.stop();
                unregisterUsage();
                if (timer) clearInterval(timer);
            },
        };
    }
}
