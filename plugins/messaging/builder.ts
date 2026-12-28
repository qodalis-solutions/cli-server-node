import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { createMessagingChoices } from './choices';
import type { Router } from 'express';
import type { AuditEntry, FlowStepType, CliConsoleModulePage, CliInstalledPlugin, ICliEventBus, ICliJob, ICliModule, CliJobOptions } from '@qodalis/cli-server-abstractions';
import type { CliDatabases, CliMigrationSource, CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { CliMessagingCommandProcessor } from './commands';
import { MESSAGING_PERMISSION_ENTRIES, MESSAGING_PREFIX, MESSAGING_PUBLIC_PREFIX, createMessagingController } from './controller';
import { createMessagingFlowSteps } from './flow-steps';
import { messagingConsolePage } from './console-page';
import { MemoryMessagingStore } from './memory-store';
import { MessagingMcpToolProvider } from './mcp';
import type { ICliMessageProvider, ProviderType } from './model';
import { messagingInstalledPlugin } from './package-info';
import { createPublicMessagingController } from './public-controller';
import { MessagingService, type MessagingServiceOptions, type RecipientResolver, type TemplateDefault } from './service';
import { SqlMessagingStore, type MessagingTableOptions } from './sql-store';
import type { MessagingStore } from './store';
import { MESSAGING_EVENTS } from './events';
import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

export { MESSAGING_PREFIX, MESSAGING_PUBLIC_PREFIX, MESSAGING_PERMISSION_ENTRIES };

/** The job scheduler the plugin registers its cleanup job on (the jobs plugin's `CliJobScheduler`, structurally). */
export interface MessagingJobScheduler {
    register(job: ICliJob, options: CliJobOptions): string;
}

export const CLEANUP_JOB_ID = 'messaging-cleanup';

export interface CliMessagingPluginResult {
    /** The choice providers of the plugin, registered by `mountPlugin`. */
    choices: CliChoiceRegistration[];
    /** The admin API (`/api/v1/qcli/messaging`). */
    prefix: typeof MESSAGING_PREFIX;
    router: Router;
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The anonymous endpoints (`/api/qcli/messaging`): provider webhooks and the unsubscribe link. */
    assetRoutes: Array<{ prefix: string; handler: Router }>;
    publicRoutes: string[];
    /** The `messaging` terminal commands. */
    module: ICliModule;
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: CliInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog (`GET /api/v1/qcli/events/catalog`) when mounted. */
    events: CliEventDeclaration[];
    consolePages: CliConsoleModulePage[];
    mcpProviders: MessagingMcpToolProvider[];
    /** The step `messaging.send`, for the flows plugin (the server shares it as `flows.steps:messaging`). */
    flowSteps: { plugin: 'messaging'; steps: FlowStepType[] };
    service: MessagingService;
    store: MessagingStore;
    /** Resolves once the store is ready and the providers are started; rejects when the schema fails. */
    ready: Promise<void>;
    setEventBus(eventBus: ICliEventBus): void;
    /** Receives the server's plugin services when mounted: the providers are listed in the health list (`messaging:<provider id>`). */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** Stops claiming, waits for the sends in flight (up to 30 s; they are not cancelled) and stops the cleanup timer. */
    dispose(): Promise<void>;
}

/**
 * The messaging plugin: `ICliMessaging.send` with queued, retried delivery and provider failover, templates, a delivery
 * log, suppressions, provider webhooks, the built-in `console`, `capture` and `webhook` providers, the `messaging`
 * commands, MCP tools and the Console's Messaging page. In memory by default; `useDatabase` keeps it in the tables of a
 * database of the databases plugin. Provider packages (`smtp`, `resend`, `fcm`, `telegram`) add provider types.
 */
export class CliMessagingBuilder {
    private store?: MessagingStore;
    private readonly options: Partial<MessagingServiceOptions> = {};
    private readonly providers: Array<{ provider: ICliMessageProvider; priority: number }> = [];
    private readonly types: ProviderType[] = [];
    private readonly templates: TemplateDefault[] = [];
    private scheduler?: MessagingJobScheduler;
    private consoleDir?: string | false;

    useMemory(): this {
        this.store = new MemoryMessagingStore();
        return this;
    }

    /** Keeps the data in the tables of a database of the databases plugin (`QcliMessage*`, migration source `qcli-messaging`). */
    useDatabase(databases: CliDatabases | { databases: CliDatabases }, name = 'main', options: MessagingTableOptions = {}): this {
        const set = 'databases' in databases && typeof (databases as { database?: unknown }).database !== 'function' ? (databases as { databases: CliDatabases }).databases : (databases as CliDatabases);
        const runner = set.database(name);
        if (!runner) throw new Error(`unknown database: ${name}`);
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const store = new SqlMessagingStore({ connection: runner.connection, ...history, ...options, history });
        try {
            runner.addSource(store.migrationSource);
        } catch {
            // already added
        }
        this.store = store;
        return this;
    }

    useConnection(connection: CliSqlConnection, options: MessagingTableOptions = {}): this {
        this.store = new SqlMessagingStore({ connection, ...options });
        return this;
    }

    useStore(store: MessagingStore): this {
        this.store = store;
        return this;
    }

    /** A provider made in code (read-only in the Console); `priority` orders the failover, lower first (default 100). */
    addProvider(provider: ICliMessageProvider, priority = 100): this {
        this.providers.push({ provider, priority });
        return this;
    }

    /** A kind of provider the Console can create (`smtp`, `resend`, ...). */
    registerProviderType(type: ProviderType): this {
        this.types.push(type);
        return this;
    }

    /** A default template (an admin override wins). */
    addTemplate(template: TemplateDefault): this {
        this.templates.push(template);
        return this;
    }

    /** Maps `userId` to addresses when a message has no `to` (a host with its own users). */
    setRecipientResolver(resolver: RecipientResolver): this {
        this.options.recipientResolver = resolver;
        return this;
    }

    /** The HTTP client of the providers (tests: recorded responses). */
    setFetch(fetchFn: typeof fetch): this {
        this.options.fetch = fetchFn;
        return this;
    }

    setAudit(audit: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>): this {
        this.options.audit = audit;
        return this;
    }

    setLogger(logger: MessagingServiceOptions['logger']): this {
        this.options.logger = logger;
        return this;
    }

    setClock(now: () => Date): this {
        this.options.now = now;
        return this;
    }

    /** Encrypts stored provider secrets and signs the unsubscribe links (without one, links stop working after a restart). */
    secret(secret: string): this {
        this.options.secret = secret;
        return this;
    }

    /** The time limit of every HTTP call of a provider in milliseconds (default 30000); a timeout is a temporary error. */
    /** Lets the webhook provider call private, loopback and link-local addresses (default: refused, DNS checked, no redirects). */
    allowPrivateWebhookHosts(allow = true): this {
        this.options.allowPrivateWebhookHosts = allow;
        return this;
    }

    /** Sends in parallel per process (default 4). */
    concurrency(n: number): this {
        this.options.concurrency = n;
        return this;
    }

    /** The lease of a claim (default 5 minutes) and the overall time limit of one send (default 2 minutes, below the lease). */
    sendTimeouts(options: { leaseMs?: number; sendDeadlineMs?: number; drainMs?: number }): this {
        Object.assign(this.options, options);
        return this;
    }

    providerTimeoutMs(ms: number): this {
        this.options.providerTimeoutMs = ms;
        return this;
    }

    /** The server's public base URL, for the unsubscribe links of marketing email. */
    publicUrl(url: string): this {
        this.options.publicUrl = url;
        return this;
    }

    perRecipientPerHour(n: number): this {
        this.options.perRecipientPerHour = n;
        return this;
    }

    /** The most decoded bytes of attachments one message takes (default 10 MB). */
    maxAttachmentBytes(bytes: number): this {
        this.options.maxAttachmentBytes = bytes;
        return this;
    }

    retentionDays(days: number): this {
        this.options.retentionDays = days;
        return this;
    }

    /** Milliseconds between ticks of the delivery worker (default 2000; 0 turns the timer off, tests call `service.tick()`). */
    tickMs(ms: number): this {
        this.options.tickMs = ms;
        return this;
    }

    /** The job scheduler (the jobs plugin's): job `messaging-cleanup`, daily. */
    useJobs(scheduler: MessagingJobScheduler | undefined): this {
        this.scheduler = scheduler;
        return this;
    }

    setConsoleDir(dir: string | false): this {
        this.consoleDir = dir;
        return this;
    }

    build(): CliMessagingPluginResult {
        const store = this.store ?? new MemoryMessagingStore();
        const service = new MessagingService({ version: messagingInstalledPlugin.version ?? '1.0.0', ...this.options, store });
        for (const type of this.types) service.registerProviderType(type);
        for (const { provider, priority } of this.providers) service.addProvider(provider, priority);
        for (const template of this.templates) service.registerTemplate(template);

        let timer: NodeJS.Timeout | undefined;
        let unsubscribeProviders: (() => void) | undefined;
        const logger = this.options.logger;
        if (this.scheduler) {
            try {
                this.scheduler.register(
                    {
                        async executeAsync(context) {
                            const removed = await service.cleanup();
                            context.properties.removed = removed;
                            if (removed === 0) context.discard();
                        },
                    },
                    { id: CLEANUP_JOB_ID, name: 'Messaging: clean up the log', description: 'Deletes the delivered, sent and failed messages older than the retention', group: 'messaging', tags: ['messaging'], interval: '24h', maxRetries: 0 },
                );
            } catch (err) {
                logger?.warn(`messaging: registering job ${CLEANUP_JOB_ID} failed: ${String(err)}`);
            }
        } else if ((this.options.tickMs ?? 2000) > 0) {
            timer = setInterval(() => {
                service.cleanup().catch((err) => logger?.warn(`messaging: cleanup failed: ${String(err)}`));
            }, 24 * 3_600_000);
            timer.unref();
        }

        const ready = (async () => {
            await store.ready;
            await service.start();
            service.startWorker();
        })();
        ready.catch((err) => logger?.warn(`messaging: startup failed: ${String(err)}`));

        const page = messagingConsolePage(this.consoleDir);
        return {
            prefix: MESSAGING_PREFIX,
            router: createMessagingController(service),
            routePermissions: [
                { path: MESSAGING_PREFIX, read: 'messaging:read', write: 'messaging:read' },
                { path: `${MESSAGING_PREFIX}/send`, read: 'messaging:send', write: 'messaging:send' },
                { path: `${MESSAGING_PREFIX}/templates`, read: 'messaging:manage', write: 'messaging:manage' },
                { path: `${MESSAGING_PREFIX}/messages`, read: 'messaging:read', write: 'messaging:manage' },
                { path: `${MESSAGING_PREFIX}/providers`, read: 'messaging:admin', write: 'messaging:admin' },
                { path: `${MESSAGING_PREFIX}/suppressions`, read: 'messaging:admin', write: 'messaging:admin' },
                { path: `${MESSAGING_PREFIX}/capture`, read: 'messaging:read', write: 'messaging:manage' },
            ],
            assetRoutes: [{ prefix: MESSAGING_PUBLIC_PREFIX, handler: createPublicMessagingController(service) }],
            publicRoutes: [`GET ${MESSAGING_PUBLIC_PREFIX}/*`],
            module: {
                name: 'messaging',
                version: messagingInstalledPlugin.version ?? '1.0.0',
                description: 'Messaging: send email, SMS, push and chat, the delivery log, templates, providers and suppressions',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '✉️',
                processors: [new CliMessagingCommandProcessor(service)],
            },
            permissions: MESSAGING_PERMISSION_ENTRIES,
            installedPlugin: messagingInstalledPlugin,
            events: MESSAGING_EVENTS,
            consolePages: page ? [page] : [],
            mcpProviders: [new MessagingMcpToolProvider(service)],
            flowSteps: { plugin: 'messaging', steps: createMessagingFlowSteps(service) },
            choices: createMessagingChoices(() => service),
            service,
            store,
            ready,
            setServices: (services) => service.setHealthServices(services),
            setEventBus: (bus) => {
                service.eventBus = bus;
                // A provider changed on another copy: read the providers again now (contract 35.7)
                unsubscribeProviders?.();
                unsubscribeProviders = bus.subscribe('messaging:providers-changed', () => void service.reloadProviders().catch(() => undefined), { title: 'Reloads the stored providers', system: true });
            },
            dispose: async () => {
                unsubscribeProviders?.();
                if (timer) clearInterval(timer);
                service.clearHealth();
                await service.drain();
            },
        };
    }
}
