/**
 * The reports service: code and UI report definitions, runs (stored per contract section 6), exports and signed links
 * (section 8), schedules and their delivery (section 10), favorites, and the `IQdReports` face other plugins use.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { existsSync, readFileSync, promises as fs } from 'fs';
import { join } from 'path';
import { CronExpressionParser } from 'cron-parser';
import { getRequestOrigin, type AuditEntry, type IQdDataExplorerService, type IQdEventBus } from '@qodalis/server-abstractions';
import { createDatasetExecutor } from './dataset-executor';
import { DefinitionManager } from './definition-manager';
import { BUILTIN_EXPORTERS, exportFileName } from './exporters';
import { formatStat } from './format';
import {
    ReportError,
    type IQdReports,
    type IReportDefinitionSource,
    type ReportDefinitionSourceInfo,
    type IReportExporter,
    type CompiledQuery,
    type IReportDataProvider,
    type ReportDataSourceHandler,
    type ReportDataSourceMeta,
    type ReportDefinition,
    type ReportExportOptions,
    type ReportQueryModel,
    type ReportRun,
    type ReportSourceInfo,
    type SourceSchema,
    ID_PATTERN,
} from './model';
import { CODE_PROVIDER, createCodeProvider, createDataExplorerProvider, DATA_EXPLORER_PROVIDER, type CodeProvider } from './providers';
import { fromStoredRun, ReportsPermissions as P, SYSTEM_CALLER, toStoredRun, type DeliveredFile, type IQdReportDelivery, type ReportSchedule, type ReportsCaller, type ReportWork, type ScheduleDelivery, type StoredRun } from './records';
import { runReport } from './run-engine';
import type { ReportsStore } from './store';
import { isValidTimeZone } from './time';
import { resolveParams, validateDefinition } from './validation';

export { SYSTEM_CALLER };
export type { ReportsCaller };

/** The part of the messaging service the reports use (`context.services.get('messaging')`). */
export interface ReportsMessaging {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    send(message: any, caller?: any): Promise<unknown>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supportsAttachments(channel: any, provider?: string): boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerTemplate(template: any): void;
}

/** The job scheduler a schedule's job is registered on (the jobs plugin's `QdJobScheduler`, structurally). */
export interface ReportsJobScheduler {
    register(job: { executeAsync(context: { properties: Record<string, unknown>; logger: { info(m: string): void } }): Promise<void> }, options: Record<string, unknown>): string;
    unregister?(id: string): boolean;
    updateOptionsAsync?(id: string, updates: Record<string, unknown>): Promise<void>;
    pauseAsync?(id: string): Promise<void>;
    resumeAsync?(id: string): Promise<void>;
    /** Runs a registered job now (the worker triggers the schedule's job for a run handed to it). */
    triggerAsync?(id: string): Promise<{ queued: boolean } | void>;
}

export interface ReportsSettings {
    maxRows: number;
    timeoutSeconds: number;
    runRetentionDays: number;
}

export const DEFAULT_SETTINGS: ReportsSettings = { maxRows: 50_000, timeoutSeconds: 60, runRetentionDays: 30 };
export const SCHEDULES_CHANGED_EVENT = 'reports.schedules.changed';
export const DELIVERY_TEMPLATE = 'reports.run.delivered';
export const scheduleJobId = (id: string) => `reports:schedule:${id}`;
/** The store's setting that holds the link secret shared by the processes of a split host. */
export const LINK_SECRET_SETTING = 'reports.linkSecret';
/** Fired when a handed-off export is ready / failed (audience: the user who asked; contract section 18). */
export const EXPORT_READY_EVENT = 'reports:export-ready';
export const EXPORT_FAILED_EVENT = 'reports:export-failed';
/** A worker's heartbeat younger than this is alive. */
export const WORKER_ALIVE_MS = 180_000;
const HEARTBEAT_MS = 60_000;
const WORKERS_REFRESH_MS = 30_000;
/** A run handed to a worker that nobody took in this time failed. */
const QUEUE_TIMEOUT_MS = 600_000;
const NO_WORKER = (format: string) => `the format "${format}" is not available here and no worker that can make it is running`;

/** The answer of an export or run-now handed to a worker (HTTP 202). */
export interface QueuedWork {
    queued: true;
    runId: string;
    reportId: string;
    status: 'queued';
    format?: string;
    /** Run now: the schedule's job the worker triggers. */
    job?: string;
}

/** `GET /reports/runs/{runId}`: how a run handed to a worker is going. */
export interface RunStatusView {
    runId: string;
    reportId: string;
    kind: 'export' | 'schedule' | 'run';
    status: 'queued' | 'running' | 'done' | 'failed';
    format?: string;
    queuedAt: string;
    error?: { code: string; message: string };
    file?: { format: string; name: string; size: number; url: string; expiresAt: string };
}

export interface ReportsServiceOptions {
    store: ReportsStore;
    filesDir: string;
    linkSecret: string;
    /** The secret was configured: it wins over the one a database store shares between processes (`reports.linkSecret`). */
    linkSecretConfigured?: boolean;
    settings?: () => ReportsSettings;
    now?: () => Date;
    logger?: { warn(m: string): void; info?(m: string): void };
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>;
    dataExplorer?: () => IQdDataExplorerService | undefined;
    messaging?: () => ReportsMessaging | undefined;
    services?: () => Record<string, unknown> | undefined;
    eventBus?: () => IQdEventBus | undefined;
    scheduler?: ReportsJobScheduler;
    /** Whether this process runs the background work (schedule jobs, retention cleanup). Default true. */
    background?: boolean;
    delivery?: IQdReportDelivery;
    /** `https://example.com`: signed links in messages are this + the files path (default: a path only). */
    publicBaseUrl?: string;
    /** The plugin's own directory for state: the url source's last good copy and the seeded ids (with a database store). */
    stateDir?: string;
    /** Milliseconds a file change waits before the source reloads (default 500). */
    watchDebounceMs?: number;
    /** Milliseconds between looks at the work handed to this process (default 5000; 0: no timer, `processWork()` by hand). */
    workPollMs?: number;
    /** Milliseconds between looks at a run handed to a worker, for a caller that waits for it (default 1000). */
    waitPollMs?: number;
    /** This process's id in the workers' heartbeat (default: random). */
    workerId?: string;
}

/** The settings-made definition sources (`definitionFiles`, ...), rebuilt when a setting changes; `signature` says whether they changed. */
export interface SettingsSources {
    signature: string;
    sources: IReportDefinitionSource[];
}

const CONTENT_TYPES: Record<string, string> = {
    csv: 'text/csv; charset=utf-8',
    zip: 'application/zip',
    json: 'application/json; charset=utf-8',
    html: 'text/html; charset=utf-8',
    svg: 'image/svg+xml; charset=utf-8',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pdf: 'application/pdf',
    png: 'image/png',
};

export const contentTypeOfFile = (name: string): string => CONTENT_TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const iso = (d: Date) => d.toISOString();

export interface ReportListItem {
    id: string;
    title: string;
    description?: string;
    category?: string;
    icon?: string;
    origin: 'code' | 'ui';
    originSource?: string;
    originTitle?: string;
    originDetail?: string;
    version: number;
    requiredPermission?: string;
    updatedAt?: string;
    favorite: boolean;
    parameters: number;
    datasets: number;
    blocks: number;
}

export interface ExportedFile {
    name: string;
    contentType: string;
    bytes: Buffer;
    run: ReportRun;
}

/** The definition without where it came from (an export or a copy is portable). */
function withoutOrigin<T extends object>(def: T): T {
    const { originSource: _source, originTitle: _title, originDetail: _detail, ...rest } = def as T & { originSource?: string; originTitle?: string; originDetail?: string };
    return rest as T;
}

/** The valid values after an error, `; providers: a, b, c` (at most 20, then `…`); nothing when there are none. */
export function validList(what: string, values: readonly string[]): string {
    if (values.length === 0) return '';
    const shown = [...values].sort().slice(0, 20).join(', ');
    return `; ${what}: ${shown}${values.length > 20 ? ', …' : ''}`;
}

export class ReportsService implements IQdReports {
    readonly store: ReportsStore;
    private readonly codeReports = new Map<string, ReportDefinition>();
    /** Reports added by plugins (`onStart`) are `plugins`, the others `code`. */
    private addingSource = 'code';
    readonly definitionSources: DefinitionManager;
    private settingsSources?: () => SettingsSources;
    private settingsSignature?: string;
    private readonly providers = new Map<string, IReportDataProvider>();
    private readonly codeProvider: CodeProvider = createCodeProvider();
    private readonly exporters = new Map<string, IReportExporter>();
    private readonly jobs = new Map<string, string>();
    private templatesFor?: ReportsMessaging;
    private delivery?: IQdReportDelivery;
    private cleanupTimer?: NodeJS.Timeout;
    private reloadTimer?: NodeJS.Timeout;
    private unsubscribe?: () => void;
    readonly workerId: string;
    private workTimer?: NodeJS.Timeout;
    private workersTimer?: NodeJS.Timeout;
    private lastBeat = 0;
    private processing = false;
    /** Formats of the live workers other than this process (a cache for `capabilities()`). */
    private workerFormats = new Set<string>();
    /** Run ids handed to this worker for a schedule, taken by the schedule's job when it starts. */
    private readonly handedRuns = new Map<string, string>();

    /** The HMAC key of the links: configured, else shared through a database store (set in `start`), else generated. */
    private linkSecret: string;

    constructor(readonly options: ReportsServiceOptions) {
        this.store = options.store;
        this.linkSecret = options.linkSecret;
        this.workerId = options.workerId ?? randomUUID();
        this.definitionSources = new DefinitionManager({
            store: options.store,
            logger: options.logger,
            now: () => this.now(),
            codeOriginOf: (id) => this.codeReports.get(id)?.originSource,
            publish: (event, payload) => void Promise.resolve(options.eventBus?.()?.publish(event, payload)).catch(() => undefined),
            stateDir: options.stateDir,
            watchDebounceMs: options.watchDebounceMs,
        });
        this.delivery = options.delivery;
        for (const e of BUILTIN_EXPORTERS) this.exporters.set(e.format, e);
        this.providers.set(DATA_EXPLORER_PROVIDER, createDataExplorerProvider({ dataExplorer: () => options.dataExplorer?.(), maxRows: () => this.settings.maxRows }));
        this.providers.set(CODE_PROVIDER, this.codeProvider);
    }

    private get settings(): ReportsSettings {
        return this.options.settings?.() ?? DEFAULT_SETTINGS;
    }
    private now(): Date {
        return this.options.now?.() ?? new Date();
    }
    private readonly warned = new Set<string>();
    private warnOnce(key: string, message: string): void {
        if (this.warned.has(key)) return;
        this.warned.add(key);
        this.warn(message);
    }

    private warn(message: string, err?: unknown): void {
        this.options.logger?.warn(`reports: ${message}${err ? `: ${err instanceof Error ? err.message : String(err)}` : ''}`);
    }
    get hasScheduler(): boolean {
        return !!this.options.scheduler;
    }
    get hasDelivery(): boolean {
        return !!this.delivery;
    }

    // ------------------------------------------------------------ IQdReports

    add(definition: Parameters<IQdReports['add']>[0]): void {
        const def = validateDefinition({ ...definition, origin: 'code', version: definition.version ?? 1 });
        this.codeReports.set(def.id, { ...def, origin: 'code', originSource: this.addingSource, originTitle: this.addingSource });
    }

    /** Runs `fn` with the reports it adds marked as coming from `source` (`plugins` for the ones other plugins ship). */
    withSource<T>(source: string, fn: () => T): T {
        const before = this.addingSource;
        this.addingSource = source;
        try {
            return fn();
        } finally {
            this.addingSource = before;
        }
    }

    /** Adds a definition source: loaded at startup (a fault stops it unless the source says `failOnError: false`), or now when the service already started. */
    addDefinitionSource(source: IReportDefinitionSource): void {
        if (this.definitionSources.hasStarted) {
            void this.definitionSources.addLate(source).catch((err) => this.warn(`definition source ${source?.id}`, err));
            return;
        }
        this.definitionSources.add(source);
    }

    /** The sources the settings describe (files, directory, urls); the plugin calls `refreshSettingsSources` when a setting changes. */
    useSettingsSources(factory: () => SettingsSources): void {
        this.settingsSources = factory;
        const current = factory();
        this.settingsSignature = current.signature;
        for (const source of current.sources) this.definitionSources.add(source, 'settings');
    }

    /** Rebuilds the settings-made sources when their settings changed (a no-op when they did not). */
    async refreshSettingsSources(): Promise<void> {
        if (!this.settingsSources) return;
        const next = this.settingsSources();
        if (next.signature === this.settingsSignature) return;
        this.settingsSignature = next.signature;
        if (!this.definitionSources.hasStarted) {
            this.definitionSources.removeGroup('settings');
            for (const source of next.sources) this.definitionSources.add(source, 'settings');
            return;
        }
        this.definitionSources.removeGroup('settings');
        for (const source of next.sources) await this.definitionSources.addLate(source, 'settings').catch((err) => this.warn(`definition source ${source.id}`, err));
    }

    /** `GET /reports/definition-sources`. */
    listDefinitionSources(caller: ReportsCaller): ReportDefinitionSourceInfo[] {
        this.require(caller, P.Admin);
        const count = (origin: string) => [...this.codeReports.values()].filter((d) => d.originSource === origin).length;
        return this.definitionSources.list({ code: count('code'), plugins: count('plugins') }).map(({ reloadable: _reloadable, ...info }) => info);
    }

    /** `POST /reports/definition-sources/{id}/reload`: loads the source now; a fault answers `source_error` and keeps its previous reports. */
    async reloadDefinitionSource(id: string, caller: ReportsCaller): Promise<ReportDefinitionSourceInfo> {
        this.require(caller, P.Admin);
        if (id === 'code' || id === 'plugins') throw ReportError.of('not_reloadable', `the source "${id}" has nothing to reload`);
        const info = await this.definitionSources.reload(id);
        const { reloadable: _reloadable, ...rest } = info as ReportDefinitionSourceInfo & { reloadable?: boolean };
        return rest;
    }

    /** True for a report that comes from code, a plugin or a `code`-mode definition source (read-only). */
    isCodeReport(id: string): boolean {
        return this.codeReports.has(id) || !!this.definitionSources.find(id);
    }

    addDataSource(id: string, handler: ReportDataSourceHandler, info?: ReportDataSourceMeta): void {
        this.codeProvider.add(id, handler, info);
    }

    addDataProvider(provider: IReportDataProvider): void {
        if (!provider || typeof provider.id !== 'string' || !ID_PATTERN.test(provider.id)) throw new Error('a data provider needs an id matching ^[a-z0-9][a-z0-9._-]{0,63}$');
        if (typeof provider.sources !== 'function' || typeof provider.execute !== 'function' || typeof provider.canUse !== 'function') throw new Error('a data provider needs sources(), canUse() and execute()');
        if (this.providers.has(provider.id)) this.warn(`the data provider "${provider.id}" is replaced by a later one`);
        this.providers.set(provider.id, provider);
    }

    /** The data providers by id (the built-in `data-explorer` and `code`, and the ones added). */
    dataProviders(): ReadonlyMap<string, IReportDataProvider> {
        return this.providers;
    }

    addExporter(exporter: IReportExporter): void {
        if (!exporter?.format || typeof exporter.export !== 'function') throw new Error('an exporter needs a format and export()');
        this.exporters.set(exporter.format, exporter);
    }

    async run(id: string, params: Record<string, unknown>, user?: string): Promise<ReportRun> {
        const def = await this.requireDefinition(id);
        return this.execute(def, params, 'UTC', { ...SYSTEM_CALLER, name: user }, { trigger: 'api', store: true, keepRows: false });
    }

    useDelivery(delivery: IQdReportDelivery | undefined): void {
        this.delivery = delivery;
    }

    exportersList(): IReportExporter[] {
        return [...this.exporters.values()];
    }

    // ------------------------------------------------------------ audit and access

    private async audit(event: string, caller: ReportsCaller, target: string, details: string, properties?: Record<string, unknown>): Promise<void> {
        if (!this.options.audit) return;
        try {
            const username = caller.name ?? 'system';
            await this.options.audit({ event, username, actor: username, target, details, ...(properties ? { properties } : {}) });
        } catch (err) {
            this.warn('audit failed', err);
        }
    }

    private require(caller: ReportsCaller, permission: string): void {
        if (!caller.can(permission)) throw new ReportError(403, 'forbidden', `forbidden: missing permission ${permission}`);
    }

    private requireAccess(def: ReportDefinition, caller: ReportsCaller, permission: string): void {
        this.require(caller, permission);
        if (def.requiredPermission && !caller.can(def.requiredPermission)) throw new ReportError(403, 'forbidden', `forbidden: missing permission ${def.requiredPermission}`);
    }

    private requireProvider(id: string): IReportDataProvider {
        const provider = this.providers.get(id);
        if (!provider) throw ReportError.of('unknown_source', `unknown data provider "${id}"${validList('providers', [...this.providers.keys()])}`, { provider: id });
        return provider;
    }

    /** Throws `source_forbidden` when the caller may not write reports on the source, `unknown_source` when it does not exist. */
    private async requireSource(provider: IReportDataProvider, source: string, caller: ReportsCaller): Promise<ReportSourceInfo> {
        if (!provider.canUse(caller, source)) throw ReportError.of('source_forbidden', `you may not use the source "${source}" of ${provider.id}`, { provider: provider.id, source });
        const info = (await provider.sources()).find((s) => s.id === source);
        if (!info) {
            const usable = (await provider.sources()).filter((s) => provider.canUse(caller, s.id)).map((s) => s.id);
            throw ReportError.of('unknown_source', `unknown source "${source}" of the provider "${provider.id}"${validList('sources', usable)}`, { provider: provider.id, source });
        }
        return info;
    }

    /**
     * Writing a UI report (save, preview, import, duplicate) needs the right to use each dataset's source (`canUse` of its
     * provider; `source_forbidden` otherwise) and a known provider and source (`unknown_source`); a model needs a provider that
     * compiles (`builder_unsupported`), a query one that takes queries (`query_unsupported`); then the provider's own `validate`.
     */
    private async assertCanUseSources(def: Pick<ReportDefinition, 'datasets'>, caller: ReportsCaller): Promise<void> {
        const seen = new Map<string, ReportSourceInfo>();
        for (const [i, ds] of def.datasets.entries()) {
            const path = `datasets[${i}].source`;
            const { provider: providerId, source, query, model } = ds.source;
            const provider = this.requireProvider(providerId);
            let info = seen.get(`${providerId}\u0000${source}`);
            if (!info) {
                info = await this.requireSource(provider, source, caller);
                seen.set(`${providerId}\u0000${source}`, info);
            }
            if (model !== undefined && (!provider.compile || !info.capabilities.builder)) throw ReportError.of('builder_unsupported', `the source "${source}" of ${providerId} does not support the visual builder`, { path: `${path}.model`, dataset: ds.id });
            if (query !== undefined && !info.capabilities.query) throw ReportError.of('query_unsupported', `the source "${source}" of ${providerId} does not take queries`, { path: `${path}.query`, dataset: ds.id });
            await provider.validate?.(ds, caller);
        }
    }

    // ------------------------------------------------------------ definitions

    async findDefinition(id: string): Promise<ReportDefinition | undefined> {
        return this.codeReports.get(id) ?? this.definitionSources.find(id) ?? (await this.store.getDefinition(id));
    }

    private async requireDefinition(id: string): Promise<ReportDefinition> {
        const def = await this.findDefinition(id);
        if (!def) throw ReportError.of('not_found', `the report "${id}" does not exist`);
        return def;
    }

    private async allDefinitions(): Promise<ReportDefinition[]> {
        const ui = await this.store.listDefinitions();
        return [...this.codeReports.values(), ...this.definitionSources.codeReports().filter((d) => !this.codeReports.has(d.id)), ...ui.filter((d) => !this.isCodeReport(d.id))];
    }

    private favoriteKey(caller: ReportsCaller): string | undefined {
        return caller.userId ?? caller.name ?? (caller.signedIn ? undefined : '_');
    }

    async listReports(query: { q?: string; category?: string; origin?: string; favorite?: boolean; page?: number; size?: number }, caller: ReportsCaller): Promise<{ items: ReportListItem[]; total: number }> {
        this.require(caller, P.Read);
        const key = this.favoriteKey(caller);
        const favorites = new Set(key ? await this.store.listFavorites(key) : []);
        const q = query.q?.trim().toLowerCase();
        const all = (await this.allDefinitions())
            .filter((d) => !d.requiredPermission || caller.can(d.requiredPermission))
            .filter((d) => (!q || `${d.id} ${d.title} ${d.description ?? ''} ${d.category ?? ''}`.toLowerCase().includes(q)) && (!query.category || d.category === query.category) && (!query.origin || d.origin === query.origin || d.originSource === query.origin) && (!query.favorite || favorites.has(d.id)))
            .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
        const size = Math.min(100, Math.max(1, query.size ?? 25));
        const page = Math.max(1, query.page ?? 1);
        return {
            total: all.length,
            items: all.slice((page - 1) * size, page * size).map((d) => ({
                id: d.id,
                title: d.title,
                ...(d.description ? { description: d.description } : {}),
                ...(d.category ? { category: d.category } : {}),
                ...(d.icon ? { icon: d.icon } : {}),
                origin: d.origin,
                ...(d.originSource ? { originSource: d.originSource } : {}),
                ...(d.originTitle ? { originTitle: d.originTitle } : {}),
                ...(d.originDetail ? { originDetail: d.originDetail } : {}),
                version: d.version,
                ...(d.requiredPermission ? { requiredPermission: d.requiredPermission } : {}),
                ...(d.updatedAt ? { updatedAt: d.updatedAt } : {}),
                favorite: favorites.has(d.id),
                parameters: d.parameters.length,
                datasets: d.datasets.length,
                blocks: d.blocks.length,
            })),
        };
    }

    async categories(caller: ReportsCaller): Promise<string[]> {
        this.require(caller, P.Read);
        return [...new Set((await this.allDefinitions()).filter((d) => !d.requiredPermission || caller.can(d.requiredPermission)).map((d) => d.category).filter((c): c is string => !!c))].sort();
    }

    async getReport(id: string, caller: ReportsCaller): Promise<ReportDefinition> {
        const def = await this.requireDefinition(id);
        this.requireAccess(def, caller, P.Read);
        return def;
    }

    private stamp(def: ReportDefinition, caller: ReportsCaller, version: number, createdAt?: string): ReportDefinition {
        const now = iso(this.now());
        return { ...def, origin: 'ui', version, createdAt: createdAt ?? now, updatedAt: now, ...(caller.name ? { updatedBy: caller.name } : {}) };
    }

    /** What `createReport` checks before it writes: the permission, the definition, the sources the caller may use and a free id. Writes nothing. */
    async checkCreate(body: unknown, caller: ReportsCaller): Promise<ReportDefinition> {
        this.require(caller, P.Write);
        const def = withoutOrigin(validateDefinition(body));
        await this.assertCanUseSources(def, caller);
        if (await this.findDefinition(def.id)) throw ReportError.of('id_taken', `the id "${def.id}" is taken`);
        return def;
    }

    async createReport(body: unknown, caller: ReportsCaller): Promise<ReportDefinition> {
        const def = await this.checkCreate(body, caller);
        const saved = this.stamp(def, caller, 1);
        if (!(await this.store.saveDefinition(saved))) throw ReportError.of('id_taken', `the id "${def.id}" is taken`);
        await this.audit('reports.report.create', caller, `reports:report/${def.id}`, `Report created: ${def.title}`, { id: def.id });
        return saved;
    }

    /** What `updateReport` checks before it writes (a code report, a missing one, the definition, a stale version, the sources); the definition and the saved one. Writes nothing. */
    async checkUpdate(id: string, body: unknown, caller: ReportsCaller): Promise<{ def: ReportDefinition; current: ReportDefinition }> {
        this.require(caller, P.Write);
        if (this.isCodeReport(id)) throw ReportError.of('code_report', `"${id}" comes from code and cannot be changed here`);
        const current = await this.store.getDefinition(id);
        if (!current) throw ReportError.of('not_found', `the report "${id}" does not exist`);
        const input = body as { version?: unknown };
        const def = validateDefinition({ ...withoutOrigin(body as object), id });
        if (typeof input?.version !== 'number' || input.version !== current.version) throw ReportError.of('stale_version', 'the report was changed by someone else; reload it and apply your change again', { version: current.version });
        await this.assertCanUseSources(def, caller);
        return { def, current };
    }

    async updateReport(id: string, body: unknown, caller: ReportsCaller): Promise<ReportDefinition> {
        const { def, current } = await this.checkUpdate(id, body, caller);
        const saved = { ...this.stamp(def, caller, current.version + 1, current.createdAt), ...(current.originSource ? { originSource: current.originSource } : {}), ...(current.originTitle ? { originTitle: current.originTitle } : {}), ...(current.originDetail ? { originDetail: current.originDetail } : {}) };
        if (!(await this.store.saveDefinition(saved, current.version))) throw ReportError.of('stale_version', 'the report was changed by someone else; reload it and apply your change again');
        await this.audit('reports.report.update', caller, `reports:report/${id}`, `Report updated: ${def.title}`, { id, version: saved.version });
        return saved;
    }

    async deleteReport(id: string, caller: ReportsCaller): Promise<void> {
        this.require(caller, P.Write);
        if (this.isCodeReport(id)) throw ReportError.of('code_report', `"${id}" comes from code and cannot be deleted`);
        const def = await this.store.getDefinition(id);
        if (!def) throw ReportError.of('not_found', `the report "${id}" does not exist`);
        for (const s of await this.store.listSchedules(id)) {
            this.unregisterJob(s.id);
            await this.store.deleteSchedule(s.id);
        }
        await this.removeRunFiles(await this.store.deleteRuns({ reportId: id }));
        await this.store.deleteFavorites(id);
        await this.store.deleteDefinition(id);
        await this.audit('reports.report.delete', caller, `reports:report/${id}`, `Report deleted: ${def.title}`, { id });
        await this.publishChanged();
    }

    async duplicateReport(id: string, body: { id?: string; title?: string } | undefined, caller: ReportsCaller): Promise<ReportDefinition> {
        this.require(caller, P.Write);
        const source = await this.requireDefinition(id);
        let newId = body?.id;
        if (!newId) {
            newId = `${id}-copy`.slice(0, 64);
            for (let n = 2; await this.findDefinition(newId); n++) newId = `${id.slice(0, 58)}-copy${n}`;
        }
        const def = validateDefinition({ ...withoutOrigin(source), id: newId, title: body?.title ?? `${source.title} (copy)`, origin: 'ui', version: 1 });
        await this.assertCanUseSources(def, caller);
        if (await this.findDefinition(def.id)) throw ReportError.of('id_taken', `the id "${def.id}" is taken`);
        const saved = this.stamp(def, caller, 1);
        await this.store.saveDefinition(saved);
        await this.audit('reports.report.duplicate', caller, `reports:report/${def.id}`, `Report duplicated from ${id}`, { id: def.id, from: id });
        return saved;
    }

    async importReport(body: { definition?: unknown; overwrite?: boolean } | undefined, caller: ReportsCaller): Promise<ReportDefinition> {
        this.require(caller, P.Write);
        const def = withoutOrigin(validateDefinition(body?.definition));
        if (this.isCodeReport(def.id)) throw ReportError.of('code_report', `"${def.id}" comes from code and cannot be replaced`);
        await this.assertCanUseSources(def, caller);
        const current = await this.store.getDefinition(def.id);
        if (current && !body?.overwrite) throw ReportError.of('id_taken', `the id "${def.id}" is taken`);
        const saved = this.stamp(def, caller, current ? current.version + 1 : 1, current?.createdAt);
        if (!(await this.store.saveDefinition(saved, current?.version))) throw ReportError.of('id_taken', `the id "${def.id}" is taken`);
        await this.audit('reports.report.import', caller, `reports:report/${def.id}`, `Report imported: ${def.title}`, { id: def.id, overwrite: !!current });
        return saved;
    }

    async definitionJson(id: string, caller: ReportsCaller): Promise<ReportDefinition> {
        return withoutOrigin(await this.getReport(id, caller));
    }

    // ------------------------------------------------------------ sources, compile, preview

    /** `GET /reports/providers`. */
    listProviders(caller: ReportsCaller): { id: string; title: string }[] {
        this.require(caller, P.Write);
        return [...this.providers.values()].map((p) => ({ id: p.id, title: p.title }));
    }

    /** `GET /reports/sources?provider=`: the sources of every provider (or one) the caller may use, each with its provider. */
    async sources(provider: string | undefined, caller: ReportsCaller): Promise<(ReportSourceInfo & { provider: string })[]> {
        this.require(caller, P.Write);
        const list = provider ? [this.requireProvider(provider)] : [...this.providers.values()];
        const out: (ReportSourceInfo & { provider: string })[] = [];
        for (const p of list) {
            try {
                for (const s of await p.sources(caller)) out.push({ provider: p.id, ...s });
            } catch (err) {
                if (provider) throw err;
                this.warn(`the provider "${p.id}" could not list its sources`, err);
            }
        }
        return out;
    }

    /** `GET /reports/sources/{provider}/{source}/schema`. */
    async sourceSchema(provider: string, source: string, caller: ReportsCaller): Promise<SourceSchema> {
        this.require(caller, P.Write);
        const p = this.requireProvider(provider);
        const info = await this.requireSource(p, source, caller);
        if (!p.schema || !info.capabilities.schema) throw new ReportError(400, 'schema_unsupported', `the source "${source}" of ${provider} has no schema`, { provider });
        return p.schema(source, caller);
    }

    /** `POST /reports/compile { provider, source, model }`: what the visual builder turns into (the Console's "Show query"). */
    async compile(body: { provider?: string; source?: string; model?: ReportQueryModel } | undefined, caller: ReportsCaller): Promise<CompiledQuery> {
        this.require(caller, P.Write);
        const p = this.requireProvider(String(body?.provider ?? ''));
        const source = String(body?.source ?? '');
        await this.requireSource(p, source, caller);
        if (!p.compile) throw ReportError.of('builder_unsupported', `the provider "${p.id}" does not support the visual builder`);
        return p.compile(source, body?.model as ReportQueryModel, {}, { lenient: true });
    }

    async preview(body: { definition?: unknown; params?: Record<string, unknown>; timeZone?: string; maxRows?: number } | undefined, caller: ReportsCaller): Promise<ReportRun> {
        this.require(caller, P.Write);
        const def = validateDefinition(body?.definition);
        await this.assertCanUseSources(def, caller);
        const maxRows = Math.min(200, Math.max(1, Math.floor(Number(body?.maxRows) || 200)));
        return this.execute(def, body?.params ?? {}, body?.timeZone ?? 'UTC', caller, { trigger: 'manual', store: false, keepRows: false, maxRows });
    }

    // ------------------------------------------------------------ runs

    private async execute(def: ReportDefinition, params: Record<string, unknown>, timeZone: string, caller: ReportsCaller, o: { trigger: ReportRun['trigger']; store: boolean; keepRows: boolean; maxRows?: number; runId?: string; replace?: boolean }): Promise<ReportRun> {
        const settings = this.settings;
        const timeoutMs = settings.timeoutSeconds * 1000;
        const run = await runReport({
            definition: def,
            params,
            timeZone,
            user: caller.name,
            trigger: o.trigger,
            now: this.now(),
            maxRows: o.maxRows ?? settings.maxRows,
            timeoutMs,
            ...(o.runId ? { runId: o.runId } : {}),
            executeDataset: createDatasetExecutor({ providers: () => this.providers, services: this.options.services }, timeoutMs),
        });
        if (o.store) {
            const stored = toStoredRun(run, o.keepRows);
            if (o.replace) {
                // The finished run keeps the request it was handed over with (the status view says what kind of work it was)
                const work = (await this.store.getRun(run.id))?.summary.work;
                await this.store.replaceRun(work ? { ...stored, summary: { ...stored.summary, work } } : stored);
            } else await this.store.saveRun(stored);
        }
        return run;
    }

    async runReportById(id: string, body: { params?: Record<string, unknown>; timeZone?: string } | undefined, caller: ReportsCaller): Promise<ReportRun> {
        const def = await this.requireDefinition(id);
        this.requireAccess(def, caller, P.Run);
        return this.execute(def, body?.params ?? {}, body?.timeZone ?? 'UTC', caller, { trigger: 'manual', store: true, keepRows: false });
    }

    async listRuns(reportId: string, query: { page?: number; size?: number }, caller: ReportsCaller): Promise<{ items: Omit<ReportRun, 'datasets' | 'charts' | 'texts'>[]; total: number }> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Read);
        const size = Math.min(100, Math.max(1, query.size ?? 25));
        const page = Math.max(1, query.page ?? 1);
        const { items, total } = await this.store.listRuns(reportId, (page - 1) * size, size);
        return {
            total,
            items: items.map((s) => {
                const { datasets: _d, charts: _c, texts: _t, ...rest } = fromStoredRun(s);
                return { ...rest, stats: s.summary.stats };
            }),
        };
    }

    async getRun(reportId: string, runId: string, caller: ReportsCaller): Promise<ReportRun> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Read);
        return fromStoredRun(await this.requireStoredRun(reportId, runId));
    }

    private async requireStoredRun(reportId: string, runId: string): Promise<StoredRun> {
        const stored = SAFE_ID.test(runId) ? await this.store.getRun(runId) : undefined;
        if (!stored || stored.reportId !== reportId) throw ReportError.of('not_found', `the run "${runId}" does not exist`);
        return stored;
    }

    // ------------------------------------------------------------ files and exports

    private fileDir(runId: string): string {
        return join(this.options.filesDir, runId);
    }

    private async writeFile(runId: string, name: string, bytes: Buffer): Promise<void> {
        await fs.mkdir(this.fileDir(runId), { recursive: true });
        await fs.writeFile(join(this.fileDir(runId), name), bytes);
    }

    private async readFile(runId: string, name: string): Promise<Buffer | undefined> {
        if (!SAFE_ID.test(name) || name.startsWith('.')) return undefined;
        try {
            return await fs.readFile(join(this.fileDir(runId), name));
        } catch {
            return undefined;
        }
    }

    private async removeRunFiles(ids: string[]): Promise<void> {
        for (const id of ids) {
            if (SAFE_ID.test(id)) await fs.rm(this.fileDir(id), { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /** Makes the file of a format for a run; with `persist` it is kept next to the run (`files`). */
    private async makeFile(run: ReportRun, def: ReportDefinition, format: string, options: ReportExportOptions, persist: boolean): Promise<ExportedFile> {
        const exporter = this.exporters.get(format);
        if (!exporter) throw ReportError.of('format_unavailable', `the format "${format}" is not available`, { format });
        const bytes = await exporter.export(run, def, options);
        const d = exporter.describe?.(run, options) ?? { contentType: exporter.contentType, extension: exporter.extension };
        const part = options.dataset ? String(options.dataset) : options.block ? String(options.block) : undefined;
        const name = exportFileName(run, d.extension, part && SAFE_ID.test(part) ? part : undefined);
        if (persist) {
            await this.writeFile(run.id, name, bytes);
            const entry = { format, name, size: bytes.length, createdAt: iso(this.now()) };
            run.files = [...run.files.filter((f) => f.name !== name), entry];
            await this.store.updateRun(run.id, { files: run.files });
        }
        return { name, contentType: d.contentType, bytes, run };
    }

    /** `GET /reports/{id}/export`: runs the report (stored with its rows and the file, trigger `export`) and answers the file. */
    async exportReport(id: string, q: { format?: string; params?: Record<string, unknown>; timeZone?: string; dataset?: string; block?: string; separator?: string }, caller: ReportsCaller): Promise<ExportedFile> {
        const def = await this.requireDefinition(id);
        this.requireAccess(def, caller, P.Run);
        const format = String(q.format ?? '');
        if (!this.exporters.has(format)) throw ReportError.of('format_unavailable', `the format "${format}" is not available`, { format });
        const run = await this.execute(def, q.params ?? {}, q.timeZone ?? 'UTC', caller, { trigger: 'export', store: true, keepRows: true });
        const file = await this.makeFile(run, def, format, { dataset: q.dataset, block: q.block, separator: q.separator }, true);
        await this.audit('reports.export', caller, `reports:report/${id}`, `Report exported as ${format}`, { format, runId: run.id });
        return file;
    }

    /**
     * `GET|POST /reports/{id}/export`: the file, or, when this process lacks the format and a live worker has it, the run handed
     * to the worker (HTTP 202, contract section 18).
     */
    async exportReportOrQueue(id: string, q: { format?: string; params?: Record<string, unknown>; timeZone?: string; dataset?: string; block?: string; separator?: string }, caller: ReportsCaller): Promise<{ file: ExportedFile } | { queued: QueuedWork }> {
        const format = String(q.format ?? '');
        if (!this.exporters.has(format)) {
            const def = await this.requireDefinition(id);
            this.requireAccess(def, caller, P.Run);
            return { queued: await this.queueExport(def, format, { params: q.params ?? {}, timeZone: q.timeZone ?? 'UTC', dataset: q.dataset, block: q.block, separator: q.separator }, caller) };
        }
        return { file: await this.exportReport(id, q, caller) };
    }

    /** `GET /reports/{id}/runs/{runId}/export`: the file, or the export handed to a worker (the stored run's rows are reused). */
    async exportStoredRunOrQueue(reportId: string, runId: string, q: { format?: string; dataset?: string; block?: string; separator?: string }, caller: ReportsCaller): Promise<{ file: ExportedFile } | { queued: QueuedWork }> {
        const format = String(q.format ?? '');
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Run);
        const stored = await this.requireStoredRun(reportId, runId);
        if (!this.exporters.has(format) && !this.cachedFileOf(stored, format, q)) {
            if (stored.data === null) throw ReportError.of('not_found', 'the rows of this run were not kept, so it cannot be exported; run the report again');
            return { queued: await this.queueExport(def, format, { params: stored.params, timeZone: stored.timeZone, dataset: q.dataset, block: q.block, separator: q.separator, sourceRunId: runId }, caller) };
        }
        return { file: await this.exportStoredRun(reportId, runId, q, caller) };
    }

    /** The file of a stored run in `format` that is already made (a worker may have made it in a format this process lacks). */
    private cachedFileOf(stored: StoredRun, format: string, q: { dataset?: string; block?: string }): { name: string } | undefined {
        if (q.dataset || q.block) return undefined;
        return stored.files.find((f) => f.format === format);
    }

    /** Exports a stored run whose rows were kept; the file is made once and cached with the run. */
    async exportStoredRun(reportId: string, runId: string, q: { format?: string; dataset?: string; block?: string; separator?: string }, caller: ReportsCaller): Promise<ExportedFile> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Run);
        const stored = await this.requireStoredRun(reportId, runId);
        const format = String(q.format ?? '');
        if (!this.exporters.has(format)) {
            // A format only a worker has: serve the file the worker already made for this run
            const made = this.cachedFileOf(stored, format, q);
            const bytes = made ? await this.readFile(stored.id, made.name) : undefined;
            if (made && bytes) return { name: made.name, contentType: contentTypeOfFile(made.name), bytes, run: fromStoredRun(stored) };
            throw ReportError.of('format_unavailable', `the format "${format}" is not available`, { format });
        }
        const run = fromStoredRun(stored);
        const options = { dataset: q.dataset, block: q.block, separator: q.separator };
        const exporter = this.exporters.get(format)!;
        const d = exporter.describe?.(run, options) ?? { contentType: exporter.contentType, extension: exporter.extension };
        const part = options.dataset ? String(options.dataset) : options.block ? String(options.block) : undefined;
        const cachedName = exportFileName(run, d.extension, part && SAFE_ID.test(part) ? part : undefined);
        const cached = await this.readFile(run.id, cachedName);
        if (cached && run.files.some((f) => f.name === cachedName)) return { name: cachedName, contentType: d.contentType, bytes: cached, run };
        if (!run.rowsKept) throw ReportError.of('not_found', 'the rows of this run were not kept, so it cannot be exported; run the report again');
        const file = await this.makeFile(run, def, format, options, true);
        await this.audit('reports.export', caller, `reports:report/${reportId}`, `Run exported as ${format}`, { format, runId });
        return file;
    }

    // ------------------------------------------------------------ signed links

    private sign(payload: string): string {
        return b64u(createHmac('sha256', this.linkSecret).update(payload).digest());
    }

    makeToken(runId: string, format: string, expiresAtSeconds: number): string {
        const payload = b64u(`${runId}.${format}.${expiresAtSeconds}`);
        return `${payload}.${this.sign(payload)}`;
    }

    /** `POST /reports/{id}/runs/{runId}/link`: a signed link to the run's file in `format` (made when missing and the rows were kept). */
    async createLink(reportId: string, runId: string, body: { format?: string; expiresInHours?: number } | undefined, caller: ReportsCaller): Promise<{ url: string; token: string; expiresAt: string; name: string }> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Run);
        const stored = await this.requireStoredRun(reportId, runId);
        const format = String(body?.format ?? '');
        const file = await this.fileOfRun(stored, def, format);
        const maxHours = this.settings.runRetentionDays * 24;
        const hours = body?.expiresInHours === undefined ? Math.min(24, maxHours) : Number(body.expiresInHours);
        if (!Number.isFinite(hours) || hours <= 0 || hours > maxHours) throw ReportError.of('invalid_parameter', `expiresInHours is from 1 to ${maxHours}`, { parameter: 'expiresInHours' });
        const expiry = Math.floor(this.now().getTime() / 1000 + hours * 3600);
        const token = this.makeToken(runId, format, expiry);
        await this.audit('reports.link.create', caller, `reports:report/${reportId}`, `Download link made for ${file.name}`, { runId, format, expiresAt: new Date(expiry * 1000).toISOString() });
        return { url: this.linkUrl(token), token, expiresAt: new Date(expiry * 1000).toISOString(), name: file.name };
    }

    /** The link's base: `publicBaseUrl`, else the origin of the request being handled (API, terminal, MCP); empty outside a request. */
    private linkBase(): string {
        return (this.options.publicBaseUrl || getRequestOrigin() || '').replace(/\/+$/, '');
    }

    linkUrl(token: string): string {
        return `${this.linkBase()}/api/qd/reports/files/${token}`;
    }

    private async fileOfRun(stored: StoredRun, def: ReportDefinition, format: string): Promise<{ name: string; bytes: Buffer }> {
        const existing = stored.files.find((f) => f.format === format);
        if (existing) {
            const bytes = await this.readFile(stored.id, existing.name);
            if (bytes) return { name: existing.name, bytes };
        }
        if (!this.exporters.has(format)) throw ReportError.of('format_unavailable', `the format "${format}" is not available`, { format });
        if (stored.data === null) throw ReportError.of('not_found', 'the rows of this run were not kept, so no file can be made; run the report again');
        const file = await this.makeFile(fromStoredRun(stored), def, format, {}, true);
        return { name: file.name, bytes: file.bytes };
    }

    /** Verifies a token of `GET /api/qd/reports/files/{token}` and returns the file. */
    async fileByToken(token: string): Promise<{ name: string; contentType: string; bytes: Buffer }> {
        const bad = () => ReportError.of('not_found', 'this link is not valid');
        const parts = String(token).split('.');
        if (parts.length !== 2) throw bad();
        const expected = Buffer.from(this.sign(parts[0]));
        const given = Buffer.from(parts[1]);
        if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw bad();
        const [runId, format, expiry] = Buffer.from(parts[0], 'base64url').toString('utf8').split('.');
        if (!runId || !format || !/^\d+$/.test(expiry ?? '') || !SAFE_ID.test(runId)) throw bad();
        if (Number(expiry) * 1000 < this.now().getTime()) throw new ReportError(410, 'link_expired', 'this link has expired');
        const stored = await this.store.getRun(runId);
        const def = stored ? await this.findDefinition(stored.reportId) : undefined;
        if (!stored || !def) throw bad();
        const file = await this.fileOfRun(stored, def, format);
        return { name: file.name, contentType: contentTypeOfFile(file.name), bytes: file.bytes };
    }

    // ------------------------------------------------------------ favorites

    async setFavorite(id: string, favorite: boolean, caller: ReportsCaller): Promise<void> {
        const def = await this.requireDefinition(id);
        this.requireAccess(def, caller, P.Read);
        const key = this.favoriteKey(caller);
        if (!key) throw new ReportError(403, 'forbidden', 'favorites need a signed-in user');
        await this.store.setFavorite(key, id, favorite);
    }

    // ------------------------------------------------------------ schedules

    private requireJobs(): ReportsJobScheduler {
        if (!this.options.scheduler) throw ReportError.of('jobs_unavailable', 'schedules need the jobs plugin');
        return this.options.scheduler;
    }

    private async validateSchedule(def: ReportDefinition, body: Record<string, unknown>, current?: ReportSchedule): Promise<Omit<ReportSchedule, 'id' | 'reportId' | 'lastRunAt' | 'lastRunId' | 'lastStatus' | 'createdAt' | 'updatedAt'>> {
        const bad = (message: string, field: string) => ReportError.of('invalid_definition', message, { path: field });
        const name = String(body.name ?? current?.name ?? '').trim();
        if (!name || name.length > 200) throw bad('name is required (up to 200 characters)', 'name');
        const cron = String(body.cron ?? current?.cron ?? '').trim();
        if (cron.split(/\s+/).length !== 5) throw bad('cron needs five fields (minute hour day month weekday)', 'cron');
        try {
            CronExpressionParser.parse(cron);
        } catch {
            throw bad('cron is not a valid expression', 'cron');
        }
        const timeZone = String(body.timeZone ?? current?.timeZone ?? 'UTC');
        if (!isValidTimeZone(timeZone)) throw bad(`unknown time zone "${timeZone}"`, 'timeZone');
        const params = (body.params ?? current?.params ?? {}) as Record<string, unknown>;
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw bad('params must be an object', 'params');
        resolveParams(def, params, timeZone, this.now());
        const formats = (body.formats ?? current?.formats ?? ['html']) as unknown;
        if (!Array.isArray(formats) || formats.length === 0 || formats.some((f) => typeof f !== 'string')) throw bad('formats must be a list of format names', 'formats');
        const workers = (formats as string[]).some((f) => !this.exporters.has(f)) ? await this.liveWorkerFormats() : new Set<string>();
        // A format only a worker has is allowed: the worker makes the schedule's files
        for (const f of formats as string[]) if (!this.exporters.has(f) && !workers.has(f)) throw ReportError.of('format_unavailable', this.options.scheduler ? NO_WORKER(f) : `the format "${f}" is not available`, { format: f });
        const rawDelivery = body.delivery === undefined ? current?.delivery ?? null : body.delivery;
        let delivery: ScheduleDelivery = null;
        if (rawDelivery !== null) {
            const d = rawDelivery as { kind?: string; channel?: string; to?: unknown; attach?: unknown };
            if (d.kind === 'hook') delivery = { kind: 'hook' };
            else if (d.kind === 'messaging') {
                if (!['email', 'sms', 'push', 'chat'].includes(String(d.channel))) throw bad('channel is email, sms, push or chat', 'delivery.channel');
                if (!Array.isArray(d.to) || d.to.length === 0 || d.to.length > 100 || d.to.some((t) => typeof t !== 'string' || !t.trim())) throw bad('to needs one to 100 recipients (addresses or user:<id>)', 'delivery.to');
                delivery = { kind: 'messaging', channel: d.channel as 'email', to: (d.to as string[]).map((t) => t.trim()), attach: d.attach === true };
            } else throw bad('delivery.kind is messaging or hook', 'delivery.kind');
        }
        return { name, cron, timeZone, params, formats: formats as string[], delivery, enabled: body.enabled === undefined ? current?.enabled ?? true : body.enabled === true };
    }

    async listSchedules(reportId: string, caller: ReportsCaller): Promise<ReportSchedule[]> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Schedule);
        this.requireJobs();
        return this.store.listSchedules(reportId);
    }

    async createSchedule(reportId: string, body: Record<string, unknown> | undefined, caller: ReportsCaller): Promise<ReportSchedule> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Schedule);
        this.requireJobs();
        const fields = await this.validateSchedule(def, body ?? {});
        const now = iso(this.now());
        const schedule: ReportSchedule = { id: randomUUID(), reportId, ...fields, lastRunAt: null, lastRunId: null, lastStatus: null, createdAt: now, updatedAt: now };
        await this.store.saveSchedule(schedule);
        this.syncJob(schedule);
        await this.audit('reports.schedule.create', caller, `reports:schedule/${schedule.id}`, `Schedule created: ${schedule.name}`, { reportId, cron: schedule.cron });
        await this.publishChanged();
        return schedule;
    }

    async updateSchedule(reportId: string, scheduleId: string, body: Record<string, unknown> | undefined, caller: ReportsCaller): Promise<ReportSchedule> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Schedule);
        this.requireJobs();
        const current = await this.requireSchedule(reportId, scheduleId);
        const fields = await this.validateSchedule(def, body ?? {}, current);
        const schedule: ReportSchedule = { ...current, ...fields, updatedAt: iso(this.now()) };
        await this.store.saveSchedule(schedule);
        this.syncJob(schedule);
        await this.audit('reports.schedule.update', caller, `reports:schedule/${scheduleId}`, `Schedule updated: ${schedule.name}`, { reportId });
        await this.publishChanged();
        return schedule;
    }

    async deleteSchedule(reportId: string, scheduleId: string, caller: ReportsCaller): Promise<void> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Schedule);
        this.requireJobs();
        const current = await this.requireSchedule(reportId, scheduleId);
        await this.store.deleteSchedule(scheduleId);
        this.unregisterJob(scheduleId);
        await this.audit('reports.schedule.delete', caller, `reports:schedule/${scheduleId}`, `Schedule deleted: ${current.name}`, { reportId });
        await this.publishChanged();
    }

    /**
     * Runs a schedule now. A process that does not run the background work, or lacks a format of the schedule that a live worker
     * has, hands the run to the worker (a `queued` run, contract section 18) and answers `{ queued: true, ... }`.
     */
    async runScheduleNow(reportId: string, scheduleId: string, caller: ReportsCaller): Promise<ReportRun | QueuedWork> {
        const def = await this.requireDefinition(reportId);
        this.requireAccess(def, caller, P.Schedule);
        this.requireJobs();
        const schedule = await this.requireSchedule(reportId, scheduleId);
        const missing = schedule.formats.filter((f) => !this.exporters.has(f));
        let handOff = this.options.background === false;
        if (!handOff && missing.length > 0) {
            const workers = await this.liveWorkerFormats();
            const lacking = missing.filter((f) => !workers.has(f));
            if (lacking.length > 0) throw ReportError.of('format_unavailable', NO_WORKER(lacking[0]), { format: lacking[0] });
            handOff = true;
        }
        await this.audit('reports.schedule.run', caller, `reports:schedule/${scheduleId}`, handOff ? 'Schedule run now (handed to the worker)' : 'Schedule run now', { reportId, ...(handOff ? { queued: true } : {}) });
        if (!handOff) return this.runSchedule(scheduleId);
        const queued = await this.queueRun(def, 'schedule', { kind: 'schedule', scheduleId, params: schedule.params, timeZone: schedule.timeZone }, caller);
        return { ...queued, job: scheduleJobId(scheduleId) };
    }

    private async requireSchedule(reportId: string, scheduleId: string): Promise<ReportSchedule> {
        const s = await this.store.getSchedule(scheduleId);
        if (!s || s.reportId !== reportId) throw ReportError.of('not_found', `the schedule "${scheduleId}" does not exist`);
        return s;
    }

    /** Runs a schedule: the report with the schedule's parameters (presets resolved now in its time zone), its files, then the delivery. */
    async runSchedule(scheduleId: string, handedRunId?: string): Promise<ReportRun> {
        try {
            return await this.runScheduleCore(scheduleId, handedRunId);
        } catch (err) {
            if (handedRunId) await this.failWork(handedRunId, err);
            throw err;
        }
    }

    private async runScheduleCore(scheduleId: string, handedRunId?: string): Promise<ReportRun> {
        const s = await this.store.getSchedule(scheduleId);
        if (!s) throw ReportError.of('not_found', `the schedule "${scheduleId}" does not exist`);
        const def = await this.findDefinition(s.reportId);
        const finish = async (run: ReportRun | undefined, status: string) => {
            await this.store.saveSchedule({ ...s, lastRunAt: run?.startedAt ?? iso(this.now()), lastRunId: run?.id ?? null, lastStatus: status, updatedAt: s.updatedAt });
        };
        if (!def) {
            await finish(undefined, 'failed');
            throw ReportError.of('not_found', `the report "${s.reportId}" of the schedule does not exist`);
        }
        const caller: ReportsCaller = { ...SYSTEM_CALLER, name: `schedule:${s.name}` };
        const run = await this.execute(def, s.params, s.timeZone, caller, { trigger: 'schedule', store: true, keepRows: true, ...(handedRunId ? { runId: handedRunId, replace: true } : {}) });
        if (run.status === 'failed') {
            await finish(run, 'failed');
            throw ReportError.of('run_failed', `the run failed: ${Object.values(run.datasets).find((d) => d.error)?.error?.message ?? 'no dataset ran'}`);
        }
        const files: DeliveredFile[] = [];
        for (const format of s.formats) {
            const file = await this.makeFile(run, def, format, {}, true);
            const token = this.makeToken(run.id, format, Math.floor(this.now().getTime() / 1000 + this.settings.runRetentionDays * 86400));
            files.push({ format, name: file.name, size: file.bytes.length, contentType: file.contentType, bytes: file.bytes, url: this.linkUrl(token) });
        }
        try {
            await this.deliver(run, files, s, def);
        } catch (err) {
            await finish(run, 'delivery_failed');
            throw ReportError.of('delivery_failed', err instanceof Error ? err.message : String(err));
        }
        await finish(run, run.status);
        return run;
    }

    private async deliver(run: ReportRun, files: DeliveredFile[], schedule: ReportSchedule, def: ReportDefinition): Promise<void> {
        const d = schedule.delivery;
        if (!d) return;
        if (d.kind === 'hook') {
            if (!this.delivery) throw new Error('no delivery hook is registered (useDelivery)');
            await this.delivery.deliver(run, files, schedule);
            return;
        }
        const messaging = this.options.messaging?.();
        if (!messaging) throw new Error('the messaging plugin is not loaded');
        this.ensureTemplates(messaging);
        const attach = d.attach && messaging.supportsAttachments(d.channel);
        // Without a request, links need publicBaseUrl: files are attached when possible, else the text has no links
        const linkable = !!this.linkBase();
        if (!attach && !linkable) this.warnOnce('links', 'scheduled deliveries need publicBaseUrl to link files: the messages are sent without download links');
        const stats = def.blocks
            .filter((b): b is Extract<ReportDefinition['blocks'][number], { type: 'stat' }> => b.type === 'stat')
            .map((b) => ({ label: b.label ?? b.title ?? b.id, value: formatStat(b, run, def) }));
        const data = {
            report: { id: def.id, title: def.title },
            run: { id: run.id, date: run.startedAt.slice(0, 10), startedAt: run.startedAt, status: run.status, timeZone: run.timeZone },
            stats,
            files: files.map((f) => ({ format: f.format, name: f.name, size: f.size, url: attach || !linkable ? '' : f.url })),
            attached: attach,
        };
        const attachments = attach ? files.map((f) => ({ name: f.name, contentType: f.contentType.split(';')[0], content: f.bytes })) : undefined;
        const addresses = d.to.filter((t) => !t.startsWith('user:'));
        const users = d.to.filter((t) => t.startsWith('user:')).map((t) => t.slice(5));
        const base = { channel: d.channel, template: DELIVERY_TEMPLATE, data, ...(attachments ? { attachments } : {}) };
        if (addresses.length) await messaging.send({ ...base, to: addresses });
        for (const userId of users) await messaging.send({ ...base, userId });
    }

    /** The default templates of `reports.run.delivered` (an admin's override wins), added once per messaging service. */
    private ensureTemplates(messaging: ReportsMessaging): void {
        if (this.templatesFor === messaging) return;
        const list = '{{#each stats}}- {{ this.label }}: {{ this.value }}\n{{/each}}';
        const files = '{{#each files}}- {{ this.name }}{{#if this.url}}: {{ this.url }}{{/if}}\n{{/each}}';
        const text = `{{ report.title }} — {{ run.date }}\n\n${list}\n${files}`;
        messaging.registerTemplate({ key: DELIVERY_TEMPLATE, channel: 'email', subject: '{{ report.title }} — {{ run.date }}', text, html: '<h2>{{ report.title }}</h2><p>{{ run.date }}</p><ul>{{#each stats}}<li>{{ this.label }}: <b>{{ this.value }}</b></li>{{/each}}</ul><ul>{{#each files}}<li>{{ this.name }}{{#if this.url}}: {{ this.url }}{{/if}}</li>{{/each}}</ul>' });
        messaging.registerTemplate({ key: DELIVERY_TEMPLATE, channel: 'chat', text });
        this.templatesFor = messaging;
    }

    // ------------------------------------------------------------ schedule jobs

    private syncJob(s: ReportSchedule): void {
        const scheduler = this.options.scheduler;
        if (!scheduler || this.options.background === false) return;
        const id = scheduleJobId(s.id);
        const known = this.jobs.get(s.id);
        const state = `${s.cron}|${s.enabled}|${s.timeZone}`;
        if (known === state) return;
        try {
            if (known === undefined) {
                scheduler.register(
                    {
                        executeAsync: async (context) => {
                            const handed = this.handedRuns.get(s.id);
                            this.handedRuns.delete(s.id);
                            const run = await this.runSchedule(s.id, handed);
                            Object.assign(context.properties, { runId: run.id, status: run.status });
                            context.logger.info(`Report ${run.reportId} ran: ${run.status}`);
                        },
                    },
                    { id, name: `Reports: ${s.name}`, description: `Runs the report ${s.reportId} (${s.cron})`, group: 'reports', tags: ['reports', `report:${s.reportId}`], schedule: s.cron, timeZone: s.timeZone, maxRetries: 0, overlapPolicy: 'skip', enabled: s.enabled },
                );
            } else {
                const [oldCron, oldEnabled, oldZone] = known.split('|');
                if (oldCron !== s.cron || oldZone !== s.timeZone) scheduler.updateOptionsAsync?.(id, { schedule: s.cron, timeZone: s.timeZone }).catch((err) => this.warn(`updating job ${id}`, err));
                if (oldEnabled !== String(s.enabled)) (s.enabled ? scheduler.resumeAsync : scheduler.pauseAsync)?.call(scheduler, id).catch((err: { code?: string }) => !/ALREADY|NOT_PAUSED/.test(String(err?.code)) && this.warn(`toggling job ${id}`, err));
            }
            this.jobs.set(s.id, state);
        } catch (err) {
            this.warn(`registering job ${id}`, err);
        }
    }

    private unregisterJob(scheduleId: string): void {
        if (this.jobs.delete(scheduleId)) this.options.scheduler?.unregister?.(scheduleJobId(scheduleId));
    }

    /** Registers the jobs of the stored schedules and removes those of schedules that are gone (start, every 5 minutes, on `reports.schedules.changed`). */
    async syncJobs(): Promise<void> {
        if (!this.options.scheduler || this.options.background === false) return;
        const schedules = await this.store.listSchedules();
        const ids = new Set(schedules.map((s) => s.id));
        for (const id of [...this.jobs.keys()]) if (!ids.has(id)) this.unregisterJob(id);
        for (const s of schedules) this.syncJob(s);
    }

    private async publishChanged(): Promise<void> {
        await this.options.eventBus?.()?.publish(SCHEDULES_CHANGED_EVENT, {}).catch(() => undefined);
    }

    // ------------------------------------------------------------ work handed to workers (contract section 18)

    /** Whether this process takes the work handed over: it runs the background work and has the jobs plugin. */
    get isWorker(): boolean {
        return !!this.options.scheduler && this.options.background !== false;
    }

    /** Reads the heartbeats: the formats of the live workers other than this process (also kept for `capabilities()`). */
    async liveWorkerFormats(): Promise<Set<string>> {
        if (!this.options.scheduler) return new Set();
        const alive = this.now().getTime() - WORKER_ALIVE_MS;
        const formats = new Set<string>();
        for (const w of await this.store.listWorkers()) {
            if (w.id === this.workerId || Date.parse(w.at) < alive) continue;
            for (const f of w.formats) formats.add(f);
        }
        this.workerFormats = formats;
        return formats;
    }

    /** Writes this process's heartbeat (its exporter formats and the time) when it is a worker. */
    async heartbeat(): Promise<void> {
        if (!this.isWorker) return;
        this.lastBeat = Date.now();
        await this.store.saveWorker({ id: this.workerId, formats: [...this.exporters.keys()], at: iso(this.now()) });
    }

    private async queueRun(def: ReportDefinition, trigger: 'export' | 'schedule', work: Omit<ReportWork, 'queuedAt' | 'user' | 'userId'>, caller: ReportsCaller): Promise<QueuedWork> {
        resolveParams(def, work.params, work.timeZone, this.now());
        const id = randomUUID();
        const queuedAt = iso(this.now());
        const stored: StoredRun = {
            id,
            reportId: def.id,
            reportVersion: def.version,
            status: 'queued',
            trigger,
            user: caller.name ?? null,
            params: work.params,
            timeZone: work.timeZone,
            startedAt: queuedAt,
            duration: 0,
            summary: { reportTitle: def.title, datasets: {}, stats: {}, charts: {}, texts: {}, work: { ...work, ...(caller.name ? { user: caller.name } : {}), ...(caller.userId ? { userId: caller.userId } : {}), queuedAt } },
            data: null,
            files: [],
        };
        await this.store.saveRun(stored);
        return { queued: true, runId: id, reportId: def.id, status: 'queued', ...(work.format ? { format: work.format } : {}) };
    }

    private async queueExport(def: ReportDefinition, format: string, o: { params: Record<string, unknown>; timeZone: string; dataset?: string; block?: string; separator?: string; sourceRunId?: string }, caller: ReportsCaller): Promise<QueuedWork> {
        const unavailable = (message: string) => ReportError.of('format_unavailable', message, { format });
        if (!this.options.scheduler) throw unavailable(`the format "${format}" is not available`);
        if (!(await this.liveWorkerFormats()).has(format)) throw unavailable(NO_WORKER(format));
        const queued = await this.queueRun(def, 'export', { kind: 'export', format, params: o.params, timeZone: o.timeZone, ...(o.dataset ? { dataset: o.dataset } : {}), ...(o.block ? { block: o.block } : {}), ...(o.separator ? { separator: o.separator } : {}), ...(o.sourceRunId ? { sourceRunId: o.sourceRunId } : {}) }, caller);
        await this.audit('reports.export', caller, `reports:report/${def.id}`, `Report export handed to the worker as ${format}`, { format, runId: queued.runId, queued: true });
        return queued;
    }

    private publish(type: string, data: Record<string, unknown>, userId?: string): void {
        void Promise.resolve(this.options.eventBus?.()?.publish(type, data, userId ? { userId } : undefined)).catch(() => undefined);
    }

    /** Ends a handed-off run as `failed` with the reason (the row keeps what it has) and tells the user. */
    private async failWork(runId: string, err: unknown): Promise<void> {
        try {
            const stored = await this.store.getRun(runId);
            if (!stored) return;
            const code = err instanceof ReportError ? err.code : 'run_failed';
            const message = err instanceof Error ? err.message : String(err);
            const work: ReportWork = { ...(stored.summary.work ?? { kind: 'export', params: stored.params, timeZone: stored.timeZone, queuedAt: stored.startedAt }), error: { code, message } };
            await this.store.replaceRun({ ...stored, status: 'failed', summary: { ...stored.summary, work } });
            if (work.kind === 'export') this.publish(EXPORT_FAILED_EVENT, { runId, reportId: stored.reportId, format: work.format, user: work.user, error: message }, work.userId);
        } catch (e) {
            this.warn(`marking run ${runId} failed`, e);
        }
    }

    /**
     * One look at the work handed to this process: takes the queued runs it can do (one at a time), and ends the ones nobody can
     * finish (`running` of a worker that stopped, `queued` for too long). Returns how many it did. The poll timer calls it.
     */
    async processWork(): Promise<number> {
        if (!this.isWorker || this.processing) return 0;
        this.processing = true;
        let done = 0;
        try {
            const now = this.now().getTime();
            const staleRunning = (this.settings.timeoutSeconds + 60) * 1000;
            for (const item of await this.store.listWork(['queued', 'running'], 50)) {
                const work = item.summary.work;
                if (!work) continue;
                const age = now - Date.parse(item.startedAt);
                if (item.status === 'running') {
                    if (age > staleRunning + QUEUE_TIMEOUT_MS) await this.failWork(item.id, ReportError.of('interrupted', 'the worker stopped before the run finished'));
                    continue;
                }
                if (age > QUEUE_TIMEOUT_MS) {
                    await this.failWork(item.id, ReportError.of('no_worker', 'no worker took the run in time'));
                    continue;
                }
                if (!(await this.canDo(work))) continue;
                if (!(await this.store.claimRun(item.id, this.workerId))) continue;
                await this.runWork(item.id, work).catch((err) => this.warn(`run ${item.id} handed to the worker`, err));
                done++;
            }
        } catch (err) {
            this.warn('looking for handed-off work failed', err);
        } finally {
            this.processing = false;
        }
        return done;
    }

    private async canDo(work: ReportWork): Promise<boolean> {
        if (work.kind === 'export') return !!work.format && this.exporters.has(work.format);
        const schedule = work.scheduleId ? await this.store.getSchedule(work.scheduleId) : undefined;
        return !schedule || schedule.formats.every((f) => this.exporters.has(f));
    }

    private async runWork(runId: string, work: ReportWork): Promise<void> {
        const stored = (await this.store.getRun(runId))!;
        try {
            if (work.kind === 'schedule') {
                await this.runHandedSchedule(runId, work);
                return;
            }
            const def = await this.findDefinition(stored.reportId);
            if (!def) throw ReportError.of('not_found', `the report "${stored.reportId}" does not exist`);
            const format = work.format!;
            const caller: ReportsCaller = { ...SYSTEM_CALLER, name: work.user };
            let run: ReportRun;
            if (work.sourceRunId) {
                // An export of a stored run: its rows, not another query
                const source = await this.store.getRun(work.sourceRunId);
                if (!source || source.data === null) throw ReportError.of('not_found', 'the rows of the run to export were not kept');
                run = { ...fromStoredRun(source), id: runId, trigger: 'export', files: [] };
                await this.store.replaceRun(handedRow(run, work, 'running'));
            } else {
                run = await this.execute(def, work.params, work.timeZone, caller, { trigger: 'export', store: false, keepRows: true, runId });
                const failed = run.status === 'failed';
                // Stays `running` until the file exists: a poll must not see `done` without its file
                await this.store.replaceRun(handedRow(run, work, failed ? run.status : 'running'));
                if (failed) throw ReportError.of('run_failed', `the run failed: ${Object.values(run.datasets).find((d) => d.error)?.error?.message ?? 'no dataset ran'}`);
            }
            const file = await this.makeFile(run, def, format, { dataset: work.dataset, block: work.block, separator: work.separator }, true);
            // The file exists: now the run takes its final status (completed/partial) with the file
            await this.store.replaceRun(handedRow(run, work, run.status));
            await this.audit('reports.export', caller, `reports:report/${def.id}`, `Report exported as ${format} by the worker`, { format, runId });
            this.publish(EXPORT_READY_EVENT, { runId, reportId: def.id, format, user: work.user, name: file.name }, work.userId);
        } catch (err) {
            await this.failWork(runId, err);
        }
    }

    /** Triggers the schedule's job so its history and logs are the job's; the job takes the handed run id. */
    private async runHandedSchedule(runId: string, work: ReportWork): Promise<void> {
        const scheduleId = work.scheduleId!;
        const scheduler = this.options.scheduler;
        const jobId = scheduleJobId(scheduleId);
        if (scheduler?.triggerAsync && this.jobs.has(scheduleId)) {
            this.handedRuns.set(scheduleId, runId);
            try {
                await scheduler.triggerAsync(jobId);
                return;
            } catch (err) {
                this.handedRuns.delete(scheduleId);
                const code = (err as { code?: string })?.code;
                if (code === 'JOB_ALREADY_RUNNING') throw ReportError.of('schedule_running', 'the schedule is already running');
                if (code !== 'JOB_NOT_FOUND') throw err;
            }
        }
        // No job here (the schedule is new and not loaded yet): run it inline with the handed run id
        await this.runSchedule(scheduleId, runId);
    }

    private statusOf(stored: StoredRun): RunStatusView {
        const work = stored.summary.work;
        const kind = work?.kind ?? 'run';
        const base = { runId: stored.id, reportId: stored.reportId, kind, ...(work?.format ? { format: work.format } : {}), queuedAt: work?.queuedAt ?? stored.startedAt } as const;
        if (stored.status === 'queued') return { ...base, status: 'queued' };
        if (stored.status === 'running') return { ...base, status: 'running' };
        if (stored.status === 'failed') return { ...base, status: 'failed', error: work?.error ?? { code: 'run_failed', message: `the run failed: ${Object.values(stored.summary.datasets).find((d) => d.error)?.error?.message ?? 'no dataset ran'}` } };
        return { ...base, status: 'done' };
    }

    /** `GET /reports/runs/{runId}`: a run's progress; a finished export carries its signed link once the file is in this process's `filesDir`. */
    async runStatus(runId: string, caller: ReportsCaller): Promise<RunStatusView> {
        const stored = SAFE_ID.test(runId) ? await this.store.getRun(runId) : undefined;
        const def = stored ? await this.findDefinition(stored.reportId) : undefined;
        if (!stored || !def) throw ReportError.of('not_found', `the run "${runId}" does not exist`);
        this.requireAccess(def, caller, P.Read);
        return this.withFile(this.statusOf(stored), stored);
    }

    private async withFile(view: RunStatusView, stored: StoredRun): Promise<RunStatusView> {
        if (view.status !== 'done' || view.kind !== 'export' || !view.format) return view;
        const made = stored.files.find((f) => f.format === view.format);
        if (!made || !(await this.readFile(stored.id, made.name))) {
            return { ...view, status: 'failed', error: { code: 'file_unavailable', message: 'the worker made the file, but it is not in this server\'s files directory (the API and the worker must share the same filesDir)' } };
        }
        const hours = Math.min(24, this.settings.runRetentionDays * 24);
        const expiry = Math.floor(this.now().getTime() / 1000 + hours * 3600);
        return { ...view, file: { format: view.format, name: made.name, size: made.size, url: this.linkUrl(this.makeToken(stored.id, view.format, expiry)), expiresAt: new Date(expiry * 1000).toISOString() } };
    }

    /** Waits for a run handed to a worker to end (polling its row), up to `timeoutMs`; the last status when it did not end. `onTick` sees every look. */
    async waitForRun(runId: string, caller: ReportsCaller, timeoutMs: number, onTick?: (view: RunStatusView) => void): Promise<RunStatusView> {
        const until = Date.now() + timeoutMs;
        for (;;) {
            const view = await this.runStatus(runId, caller);
            onTick?.(view);
            if (view.status === 'done' || view.status === 'failed' || Date.now() >= until) return view;
            await new Promise((resolve) => setTimeout(resolve, this.options.waitPollMs ?? 1000));
        }
    }

    /** How long a caller waits for an export handed to a worker: the run's time limit and 30 seconds for the pick-up and the file. */
    get handoffWaitMs(): number {
        return this.settings.timeoutSeconds * 1000 + 30_000;
    }

    // ------------------------------------------------------------ lifecycle

    /** Deletes the runs (and their files) older than the retention. */
    async cleanup(): Promise<number> {
        const cutoff = iso(new Date(this.now().getTime() - this.settings.runRetentionDays * 86_400_000));
        const ids = await this.store.deleteRuns({ before: cutoff });
        await this.removeRunFiles(ids);
        return ids.length;
    }

    /**
     * With a database store and no configured secret, every process (API, workers) signs and checks links with the one in the store
     * (`reports.linkSecret`, created once): a secret file of an older version seeds it, so links already sent keep working.
     */
    private async shareLinkSecret(): Promise<void> {
        if (this.options.linkSecretConfigured || this.store.kind !== 'database' || !this.store.getOrCreateSetting) return;
        let seed = this.options.linkSecret;
        try {
            const file = this.options.stateDir ? join(this.options.stateDir, 'link-secret') : '';
            const old = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
            if (old) seed = old;
        } catch {
            // no readable file: the generated one seeds it
        }
        this.linkSecret = await this.store.getOrCreateSetting(LINK_SECRET_SETTING, seed);
    }

    /** Starts the background work: retention cleanup (now and hourly), the schedule jobs and their reload (event and every 5 minutes). */
    async start(): Promise<void> {
        await this.store.ready;
        await this.shareLinkSecret();
        await this.definitionSources.start();
        if (this.options.scheduler) {
            await this.heartbeat().catch((err) => this.warn('heartbeat failed', err));
            await this.liveWorkerFormats().catch((err) => this.warn('reading the workers failed', err));
            this.workersTimer = setInterval(() => {
                void this.liveWorkerFormats().catch((err) => this.warn('reading the workers failed', err));
                if (Date.now() - this.lastBeat >= HEARTBEAT_MS - 1000) void this.heartbeat().catch((err) => this.warn('heartbeat failed', err));
            }, WORKERS_REFRESH_MS);
            this.workersTimer.unref();
            const poll = this.options.workPollMs ?? 5000;
            if (this.isWorker && poll > 0) {
                this.workTimer = setInterval(() => void this.processWork(), poll);
                this.workTimer.unref();
            }
        }
        if (this.options.background === false) return;
        this.cleanup().catch((err) => this.warn('cleanup failed', err));
        this.cleanupTimer = setInterval(() => this.cleanup().catch((err) => this.warn('cleanup failed', err)), 3_600_000);
        this.cleanupTimer.unref();
        if (this.options.scheduler) {
            await this.syncJobs().catch((err) => this.warn('loading schedules failed', err));
            this.reloadTimer = setInterval(() => this.syncJobs().catch((err) => this.warn('reloading schedules failed', err)), 300_000);
            this.reloadTimer.unref();
        }
    }

    /** Reloads the schedule jobs when another process (the API) publishes `reports.schedules.changed` on the server's event bus. */
    attachEventBus(bus: IQdEventBus): void {
        this.unsubscribe?.();
        if (!this.options.scheduler || this.options.background === false) return;
        this.unsubscribe = bus.subscribe(SCHEDULES_CHANGED_EVENT, () => void this.syncJobs().catch((err) => this.warn('reloading schedules failed', err)), { title: 'Reloads the report schedules', system: true });
    }

    dispose(): void {
        if (this.workTimer) clearInterval(this.workTimer);
        if (this.workersTimer) clearInterval(this.workersTimer);
        if (this.isWorker) void this.store.deleteWorker(this.workerId).catch(() => undefined);
        if (this.cleanupTimer) clearInterval(this.cleanupTimer);
        if (this.reloadTimer) clearInterval(this.reloadTimer);
        this.unsubscribe?.();
        this.definitionSources.dispose();
    }

    // ------------------------------------------------------------ capabilities

    capabilities(): Record<string, unknown> {
        const messaging = this.options.messaging?.();
        const delivery: string[] = [];
        if (this.delivery) delivery.push('hook');
        if (messaging) delivery.push('messaging');
        return {
            reports: {
                formats: [...this.exporters.values()].map((e) => ({ format: e.format, title: e.title, contentType: e.contentType })),
                /** Formats only a live worker can make: exports in them are queued (`202`). */
                queuedFormats: [...this.workerFormats].filter((f) => !this.exporters.has(f)),
                /** How long a run may take (the Console waits this + 30 s for queued work). */
                timeoutSeconds: this.settings.timeoutSeconds,
                schedules: !!this.options.scheduler,
                delivery,
                builder: !!this.options.dataExplorer?.(),
                attachments: !!messaging && (messaging.supportsAttachments('email') || messaging.supportsAttachments('chat')),
            },
        };
    }
}

/** A handed run's stored row with its work; `status` overrides the run's own (a handed export stays `running` until its file exists). */
function handedRow(run: ReportRun, work: ReportWork, status: StoredRun['status']): StoredRun {
    const row = toStoredRun(run, true);
    return { ...row, status, summary: { ...row.summary, work } };
}
