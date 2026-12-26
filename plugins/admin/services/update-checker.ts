import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { randomBytes } from 'crypto';
import {
    CLI_UPDATES_READ_PERMISSION,
    CliNotificationKeys,
    type CliUpdateItem,
    type CliUpdatesResult,
    type ICliCache,
    type ICliJob,
    type ICliNotifications,
} from '@qodalis/cli-server-abstractions';
import { compareConsolePluginVersions, type ConsoleMarketplace, type MarketplaceFetch, type MarketplaceFetchResponse } from './console-marketplace';
import { SERVER_CORE_PACKAGE, SERVER_PLUGIN_PLATFORM, type ServerPluginMarketplace } from './server-plugin-marketplace';

/** How often the server checks for updates. */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 3_600_000;
/** The first check after a start (unless the last result is fresher than the interval). */
export const UPDATE_CHECK_INITIAL_DELAY_MS = 60_000;
/** The job id when the jobs plugin schedules the check. */
export const UPDATE_CHECK_JOB_ID = 'updates:check';
/** The file the last result is kept in, below the data directory. */
export const UPDATES_FILE = 'updates.json';
/** The key of the last result in the namespace `admin` of the cache. */
export const UPDATES_CACHE_KEY = 'updates';
/** The key whose cross-copy lock makes one copy check at a time, and how long it is held (contract 36). */
export const UPDATES_CHECK_LOCK_KEY = 'updates-check';
/** The lock is held this long beyond what the check can take (the sum of its fetches' timeouts), so a check that is still running never loses it (contract 38). */
export const UPDATES_LOCK_MARGIN_SECONDS = 30;
/** The Console tab the update notifications open. */
export const UPDATES_LINK = '/plugins?tab=updates';
/** Most marketplace pages read per kind (100 plugins each). */
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

/** The `updates` option of the admin builder (`setUpdateChecks`). */
export interface UpdateCheckOptions {
    /** Check periodically (default true); "Check now" works either way. */
    enabled?: boolean;
    /** Between checks (default 6 hours). */
    intervalMs?: number;
    /** The first check after a start (default 60 s; a fresher last result waits until it is due). */
    initialDelayMs?: number;
}

/** The part of the jobs plugin's scheduler the checker uses. */
export interface UpdateCheckScheduler {
    register(job: ICliJob, options: { id: string; name: string; description: string; group: string; tags: string[]; interval: string }): string;
    getRegistration?(id: string): unknown;
}

export interface UpdateCheckerDeps {
    console?: ConsoleMarketplace;
    /** @deprecated Use `console`. */
    dashboard?: ConsoleMarketplace;
    server?: ServerPluginMarketplace;
    /** The running server's version (`@qodalis/cli-server-node`). */
    serverVersion: () => string | null;
    /** Where the server package's newest version is read (`<registry>/<package>/latest`). */
    npmRegistry: string;
    fetch: MarketplaceFetch;
    timeoutMs?: number;
    notifications?: () => ICliNotifications | undefined;
    /** The jobs plugin's scheduler when one is mounted (read when the checks start). */
    scheduler?: () => UpdateCheckScheduler | undefined;
    /** The cache the last result is kept in, the namespace `admin` (key `updates`, twice the interval): one copy checks, the others read (contract 35.5). */
    cache?: () => ICliCache | undefined;
    /** The file the last result is kept in (none: memory only); the cold start when nothing is kept. */
    file?: string;
    now?: () => Date;
    /** The server's health list (contract 37): `plugin-store` and `npm-registry` are `ok` after a check that read them, `failing` after one that could not. */
    health?: () => { reportOk(id: string): void; reportFailure(id: string, error: unknown): void } | undefined;
}

/** `consolePlugins` and its old name `dashboardPlugins` hold the same list (one array). */
const withConsolePlugins = <T extends CliUpdatesResult>(r: T, list: CliUpdateItem[]): T => Object.assign(r, { consolePlugins: list, dashboardPlugins: list });

const emptyResult = (): CliUpdatesResult =>
    withConsolePlugins({ checkedAt: null, checking: false, server: null, consolePlugins: [], dashboardPlugins: [], serverPlugins: [], codePlugins: [], count: 0 }, []);

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** `update:dashboard:<name>`, `update:server:<name>`, `update:code:<kind>:<package>`, `update:core:<package>`. */
export function updateNotificationKey(item: Pick<CliUpdateItem, 'kind' | 'name' | 'package' | 'source'>): string {
    if (item.kind === 'core') return `${CliNotificationKeys.UpdatePrefix}core:${item.package}`;
    if (item.source === 'code') return `${CliNotificationKeys.UpdatePrefix}code:${item.kind}:${item.package}`;
    return `${CliNotificationKeys.UpdatePrefix}${item.kind}:${item.name}`;
}

/** The install commands per platform of a marketplace server plugin (this server's first, at the version given). */
function installCommands(platforms: unknown, own: { package: string; latest: string | null }): Record<string, string> {
    const list: Array<Record<string, unknown>> = Array.isArray(platforms)
        ? (platforms as Array<Record<string, unknown>>)
        : platforms && typeof platforms === 'object'
          ? Object.entries(platforms as Record<string, Record<string, unknown>>).map(([platform, p]) => ({ ...(p ?? {}), platform }))
          : [];
    const out: Record<string, string> = { [SERVER_PLUGIN_PLATFORM]: `npm install ${own.package}${own.latest ? `@${own.latest}` : ''}` };
    for (const p of list) {
        const platform = text(p.platform);
        const pkg = text(p.package);
        if (!platform || platform === SERVER_PLUGIN_PLATFORM || !pkg) continue;
        const latest = text(p.latest);
        out[platform] =
            text(p.install) ??
            (platform === 'python'
                ? `pip install --upgrade ${pkg}${latest ? `==${latest}` : ''}`
                : platform === 'dotnet'
                  ? `dotnet add package ${pkg}${latest ? ` --version ${latest}` : ''}`
                  : `${pkg}${latest ? `@${latest}` : ''}`);
    }
    return out;
}

/**
 * Checks the marketplace (and npm for the server package) for newer versions: Console and server plugins installed
 * from the marketplace (updated here), plugins the host adds in code (updated in code), and the server package. Every
 * update becomes a notification (`update:…`, permission `updates:read`) resolved once it no longer applies. Runs every
 * 6 hours (a job of the jobs plugin when one is mounted, else a timer) and on demand (`POST /updates/check`); the last
 * result is kept in `<dataDir>/updates.json`.
 */
export class UpdateChecker {
    private last: CliUpdatesResult = emptyResult();
    private running?: Promise<CliUpdatesResult>;
    private timers: NodeJS.Timeout[] = [];
    private started = false;
    private readonly now: () => Date;

    constructor(
        private readonly deps: UpdateCheckerDeps,
        private readonly options: UpdateCheckOptions = {},
    ) {
        this.now = deps.now ?? (() => new Date());
        this.last = this.readFile() ?? emptyResult();
    }

    /** The last result (`GET /updates`). */
    result(): CliUpdatesResult {
        return { ...JSON.parse(JSON.stringify(this.last)), checking: !!this.running } as CliUpdatesResult;
    }

    /** The longest a check can take: every page of both stores and the npm registry, each with the fetch's timeout (default 15 s). */
    private budgetSeconds(): number {
        return Math.ceil(((2 * MAX_PAGES + 1) * (this.deps.timeoutMs ?? 15_000)) / 1000);
    }

    /** Checks now; a check already running is joined. */
    check(force = true): Promise<CliUpdatesResult> {
        this.running ??= this.checkShared(force).finally(() => {
            this.running = undefined;
        });
        return this.running.then(() => this.result());
    }

    private get intervalMs(): number {
        return this.options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
    }

    /**
     * A check that keeps its result in the cache (`admin:updates`, twice the interval). One copy checks at a time (contract 36): the check runs under the
     * cache's cross-copy lock of the key `admin:updates-check` (held for the check's budget plus 30 seconds), and a copy that does not get it waits for the result of the one that
     * has it and takes that. The kept result is never deleted first (a copy that is late would throw away what another just stored); `force` is a check
     * somebody asked for, a scheduled one (`force` false) takes the kept result instead when it is younger than 0.9 intervals, also when it was stored
     * while this copy waited for the lock. A check that failed (the result has an `error`) is not stored: the next one runs again.
     */
    private async checkShared(force = true): Promise<CliUpdatesResult> {
        const cache = this.deps.cache?.();
        if (!cache) return this.run();
        let ran = false;
        const kept = await cache.getOrCreate<CliUpdatesResult>(
            UPDATES_CHECK_LOCK_KEY,
            async () => {
                if (!force) {
                    const recent = await cache.get<CliUpdatesResult>(UPDATES_CACHE_KEY);
                    if (recent?.checkedAt && this.now().getTime() - Date.parse(recent.checkedAt) < this.intervalMs * 0.9) return recent;
                }
                ran = true;
                const { checking: _c, ...rest } = await this.run();
                const result = rest as CliUpdatesResult;
                if (!result.error) await cache.set(UPDATES_CACHE_KEY, result, { ttl: Math.max(1, Math.ceil((2 * this.intervalMs) / 1000)) });
                return result;
            },
            // The result is kept for a second only: what copies that were waiting for the lock take; the real entry is admin:updates.
            // One budget (contract 38): the factory may take as long as the fetches can, and the lock outlives it
            { ttl: 1, factoryTimeout: this.budgetSeconds(), lockSeconds: this.budgetSeconds() + UPDATES_LOCK_MARGIN_SECONDS },
        );
        if (!ran) this.adopt(kept);
        return this.last;
    }

    /** The result another copy kept, as this copy's last one: its server version is this copy's own and what this copy installed meanwhile is taken off. */
    private adopt(kept: CliUpdatesResult): void {
        const consolePlugins = Array.isArray(kept.consolePlugins) ? kept.consolePlugins : [];
        const next: CliUpdatesResult = {
            ...emptyResult(),
            checkedAt: kept.checkedAt ?? null,
            ...(typeof kept.error === 'string' ? { error: kept.error } : {}),
            server: kept.server ?? null,
            serverPlugins: Array.isArray(kept.serverPlugins) ? kept.serverPlugins : [],
            codePlugins: Array.isArray(kept.codePlugins) ? kept.codePlugins : [],
        };
        withConsolePlugins(next, consolePlugins);
        if (next.server) {
            const current = this.deps.serverVersion();
            next.server = { ...next.server, current, updateAvailable: !!current && !!next.server.latest && compareConsolePluginVersions(next.server.latest, current) > 0 };
        }
        next.count = countOf(next);
        this.last = next;
        this.save();
        const prefix = CliNotificationKeys.UpdatePrefix;
        this.publish(next, [`${prefix}dashboard:`, `${prefix}code:dashboard:`, `${prefix}server:`, `${prefix}code:server:`, `${prefix}core:`]);
        this.refreshInstalled();
    }

    /** The last result, newer than this copy's own when another copy checked since (`GET /updates`, the `admin updates` command, the MCP tool). */
    async current(): Promise<CliUpdatesResult> {
        const kept = await this.deps.cache?.()?.get<CliUpdatesResult>(UPDATES_CACHE_KEY);
        if (kept?.checkedAt && (!this.last.checkedAt || kept.checkedAt > this.last.checkedAt)) this.adopt(kept);
        return this.result();
    }

    /** A scheduled check: runs unless a copy of the server checked less than 0.9 intervals ago, whose result is taken instead. */
    async checkIfDue(): Promise<CliUpdatesResult> {
        const kept = await this.deps.cache?.()?.get<CliUpdatesResult>(UPDATES_CACHE_KEY);
        if (kept?.checkedAt && this.now().getTime() - Date.parse(kept.checkedAt) < this.intervalMs * 0.9) {
            if (kept.checkedAt > (this.last.checkedAt ?? '')) this.adopt(kept);
            return this.result();
        }
        return this.check(false);
    }

    /**
     * Starts the periodic checks: the first after `initialDelayMs` (or when the last result is due), then every
     * `intervalMs`, through the jobs plugin's scheduler when there is one.
     */
    start(): void {
        if (this.started || this.options.enabled === false) return;
        this.started = true;
        const interval = this.options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
        const age = this.last.checkedAt ? this.now().getTime() - Date.parse(this.last.checkedAt) : Infinity;
        const first = Math.max(this.options.initialDelayMs ?? UPDATE_CHECK_INITIAL_DELAY_MS, Number.isFinite(age) ? interval - age : 0);
        const firstTimer = setTimeout(() => void this.checkIfDue().catch(() => undefined), first);
        firstTimer.unref?.();
        this.timers.push(firstTimer);
        const scheduler = this.deps.scheduler?.();
        if (scheduler && interval % 1000 === 0) {
            try {
                if (!scheduler.getRegistration?.(UPDATE_CHECK_JOB_ID)) {
                    scheduler.register(
                        {
                            executeAsync: async (context) => {
                                const result = await this.checkIfDue();
                                context.logger.info(`${result.count} update(s) available${result.error ? ` (${result.error})` : ''}`);
                                if (result.error) throw new Error(result.error);
                            },
                        },
                        {
                            id: UPDATE_CHECK_JOB_ID,
                            name: UPDATE_CHECK_JOB_ID,
                            description: 'Checks the plugin store and npm for newer versions of the plugins and the server',
                            group: 'system',
                            tags: ['system', 'updates'],
                            interval: `${Math.round(interval / 1000)}s`,
                        },
                    );
                }
                return;
            } catch {
                // the scheduler refused it: a timer instead
            }
        }
        const timer = setInterval(() => void this.checkIfDue().catch(() => undefined), interval);
        timer.unref?.();
        this.timers.push(timer);
    }

    stop(): void {
        for (const t of this.timers.splice(0)) clearTimeout(t);
        this.started = false;
    }

    /**
     * After an install, update or removal: drops the marketplace updates whose installed version caught up (or that
     * were removed) and resolves their notifications, without asking the marketplace again.
     */
    refreshInstalled(): void {
        const consoleMarketplace = this.consoleMarketplace;
        const installedServer = new Map((this.deps.server ? this.deps.server.installedRecords() : []).map((r) => [r.name, r.version]));
        const stale = (item: CliUpdateItem, versions: Map<string, string>) => {
            const current = versions.get(item.name);
            return !current || !item.latest || compareConsolePluginVersions(item.latest, current) <= 0;
        };
        // An official module installed under its old name stays an update until it is installed under the new one
        const staleConsole = (item: CliUpdateItem) => {
            const record = consoleMarketplace?.recordOf(item.name);
            if (!record || !item.latest) return true;
            const order = compareConsolePluginVersions(item.latest, record.version);
            return record.name === item.name ? order <= 0 : order < 0;
        };
        const gone = [...this.last.consolePlugins.filter(staleConsole), ...this.last.serverPlugins.filter((i) => stale(i, installedServer))];
        if (gone.length === 0) return;
        withConsolePlugins(
            this.last,
            this.last.consolePlugins.filter((i) => !gone.includes(i)),
        );
        this.last.serverPlugins = this.last.serverPlugins.filter((i) => !gone.includes(i));
        this.last.count = countOf(this.last);
        const notifications = this.deps.notifications?.();
        for (const item of gone) notifications?.resolve(updateNotificationKey(item));
        this.save();
    }

    private async run(): Promise<CliUpdatesResult> {
        const errors: string[] = [];
        // The categories that answered: only their notifications are resolved
        const answered: string[] = [];
        let consoleStore: string | undefined;
        let serverStore: string | undefined;
        const next: CliUpdatesResult = { ...emptyResult(), checkedAt: null };
        const prefix = CliNotificationKeys.UpdatePrefix;

        if (this.consoleMarketplace) {
            try {
                for (const item of await this.consoleItems()) {
                    if (!item.installed || !item.updateAvailable) continue;
                    const latest = text(item.version) ?? text(item.latest) ?? null;
                    const base = {
                        // The wire value of a Console plugin's kind stays `dashboard` (the Console also accepts `console`)
                        kind: 'dashboard' as const,
                        name: item.name,
                        package: item.name,
                        title: text(item.title) ?? item.name,
                        icon: text(item.icon) ?? null,
                        current: item.installed.version,
                        latest,
                        updateAvailable: true,
                    };
                    if (item.installed.source === 'marketplace') {
                        next.consolePlugins.push({ ...base, source: 'marketplace', canUpdate: item.allowed, ...(item.blockedReason ? { reason: item.blockedReason } : {}) });
                    } else {
                        next.codePlugins.push({ ...base, source: 'code', canUpdate: false, reason: 'update in code', install: { [SERVER_PLUGIN_PLATFORM]: `npm install ${item.name}${latest ? `@${latest}` : ''}` } });
                    }
                }
                answered.push(`${prefix}dashboard:`, `${prefix}code:dashboard:`);
                consoleStore = 'ok';
            } catch (err) {
                errors.push(`Console plugins: ${(err as Error).message}`);
                consoleStore = (err as Error).message;
            }
        }

        if (this.deps.server) {
            try {
                for (const item of await this.serverItems()) {
                    if (!item.installed || !item.updateAvailable || !item.platform) continue;
                    const base = {
                        kind: 'server' as const,
                        name: item.name,
                        package: item.platform.package,
                        title: text(item.title) ?? item.name,
                        icon: text(item.icon) ?? null,
                        current: item.installed.version,
                        latest: item.platform.latest,
                        updateAvailable: true,
                    };
                    if (item.installed.source === 'marketplace') {
                        next.serverPlugins.push({ ...base, source: 'marketplace', canUpdate: item.allowed, ...(item.blockedReason ? { reason: item.blockedReason } : {}) });
                    } else {
                        next.codePlugins.push({
                            ...base,
                            source: 'code',
                            canUpdate: false,
                            reason: 'update in code',
                            install: installCommands(item.platforms, { package: item.platform.package, latest: item.platform.latest }),
                        });
                    }
                }
                answered.push(`${prefix}server:`, `${prefix}code:server:`);
                serverStore = 'ok';
            } catch (err) {
                errors.push(`server plugins: ${(err as Error).message}`);
                serverStore = (err as Error).message;
            }
        }

        // The Plugin store as the health list sees it: a check that read it, or the first error of the ones that could not
        const storeError = [consoleStore, serverStore].find((r) => r !== undefined && r !== 'ok');
        if (storeError !== undefined) this.deps.health?.()?.reportFailure('plugin-store', storeError);
        else if (consoleStore === 'ok' || serverStore === 'ok') this.deps.health?.()?.reportOk('plugin-store');

        const current = this.deps.serverVersion();
        try {
            const latest = await this.npmLatest(SERVER_CORE_PACKAGE);
            const updateAvailable = !!current && !!latest && compareConsolePluginVersions(latest, current) > 0;
            next.server = {
                kind: 'core',
                name: SERVER_CORE_PACKAGE,
                package: SERVER_CORE_PACKAGE,
                title: 'Server',
                current,
                latest,
                source: 'npm',
                updateAvailable,
                canUpdate: false,
                reason: 'update the server packages in code (every @qodalis/cli-server-* package shares the version)',
                install: { [SERVER_PLUGIN_PLATFORM]: `npm install ${SERVER_CORE_PACKAGE}${latest ? `@${latest}` : ''}` },
            };
            answered.push(`${prefix}core:`);
            this.deps.health?.()?.reportOk('npm-registry');
        } catch (err) {
            this.deps.health?.()?.reportFailure('npm-registry', (err as Error).message);
            errors.push(`server package: ${(err as Error).message}`);
            next.server = this.last.server ? { ...this.last.server, current } : null;
        }

        // A category that did not answer keeps its last items
        if (!answered.includes(`${prefix}dashboard:`)) {
            withConsolePlugins(next, this.last.consolePlugins);
            next.codePlugins.push(...this.last.codePlugins.filter((i) => i.kind === 'dashboard'));
        }
        if (!answered.includes(`${prefix}server:`)) {
            next.serverPlugins = this.last.serverPlugins;
            next.codePlugins.push(...this.last.codePlugins.filter((i) => i.kind === 'server'));
        }
        next.checkedAt = this.now().toISOString();
        if (errors.length) next.error = errors.join('; ');
        next.count = countOf(next);
        this.last = next;
        this.save();
        this.publish(next, answered);
        return next;
    }

    /** One notification per update; those of the categories that answered and no longer apply are resolved. */
    private publish(result: CliUpdatesResult, answered: string[]): void {
        const notifications = this.deps.notifications?.();
        if (!notifications) return;
        const items = [...result.consolePlugins, ...result.serverPlugins, ...result.codePlugins, ...(result.server?.updateAvailable ? [result.server] : [])];
        const keys: string[] = [];
        for (const item of items) {
            const key = updateNotificationKey(item);
            keys.push(key);
            const versions = `${item.current ?? '?'} → ${item.latest ?? '?'}`;
            const title =
                item.kind === 'core'
                    ? `Server update available: ${item.latest}`
                    : item.source === 'code'
                      ? `Update in code: ${item.title} ${item.latest}`
                      : `Update available: ${item.title} ${item.latest}`;
            const message =
                item.kind === 'core'
                    ? `${item.package} ${versions}. Update the server packages in code and restart.`
                    : item.source === 'code'
                      ? `${item.package} ${versions}. The host adds it in code: ${Object.values(item.install ?? {})[0] ?? 'update its package'}, then restart.`
                      : `${item.package} ${versions}.${item.canUpdate ? '' : ` ${item.reason ?? ''}`}`.trim();
            try {
                notifications.notify({
                    key,
                    kind: 'update',
                    severity: 'info',
                    title: title.slice(0, 200),
                    message,
                    link: UPDATES_LINK,
                    requiredPermission: CLI_UPDATES_READ_PERMISSION,
                    data: { kind: item.kind, name: item.name, package: item.package, current: item.current, latest: item.latest, source: item.source, canUpdate: item.canUpdate },
                });
            } catch {
                // an item the notification rules refuse (a huge name): listed by GET /updates all the same
            }
        }
        for (const p of answered) notifications.resolveMissing(p, keys);
    }

    /** The Console plugins' marketplace (`deps.console`, else its old name `deps.dashboard`). */
    private get consoleMarketplace(): ConsoleMarketplace | undefined {
        return this.deps.console ?? this.deps.dashboard;
    }

    private async consoleItems() {
        const all = [];
        for (let page = 1; page <= MAX_PAGES; page++) {
            const res = await this.consoleMarketplace!.search({ page, pageSize: PAGE_SIZE });
            all.push(...res.items);
            if (res.items.length === 0 || all.length >= res.total) break;
        }
        return all;
    }

    private async serverItems() {
        const all = [];
        for (let page = 1; page <= MAX_PAGES; page++) {
            const res = await this.deps.server!.search({ page, pageSize: PAGE_SIZE, platform: 'this' });
            all.push(...res.items);
            if (res.items.length === 0 || all.length >= res.total) break;
        }
        return all;
    }

    /** `dist-tags.latest` of a package on the npm registry (`<registry>/<package>/latest`). */
    private async npmLatest(pkg: string): Promise<string | null> {
        const url = `${this.deps.npmRegistry}/${pkg.replace('/', '%2f')}/latest`;
        let res: MarketplaceFetchResponse;
        try {
            res = await this.deps.fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(this.deps.timeoutMs ?? 15_000) });
        } catch {
            throw new Error('npm registry unreachable');
        }
        if (res.status === 404) return null;
        if (!res.ok) throw new Error('npm registry unreachable');
        const body = (await res.json().catch(() => undefined)) as { version?: unknown } | undefined;
        return text(body?.version) ?? null;
    }

    private readFile(): CliUpdatesResult | undefined {
        const file = this.deps.file;
        if (!file || !existsSync(file)) return undefined;
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CliUpdatesResult>;
            if (!parsed || typeof parsed !== 'object') return undefined;
            const list = (v: unknown) => (Array.isArray(v) ? (v as CliUpdateItem[]) : []);
            // A file written before the rename has only `dashboardPlugins`
            const consolePlugins = list(parsed.consolePlugins ?? parsed.dashboardPlugins);
            const result: CliUpdatesResult = {
                checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : null,
                checking: false,
                ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
                server: parsed.server && typeof parsed.server === 'object' ? parsed.server : null,
                consolePlugins,
                dashboardPlugins: consolePlugins,
                serverPlugins: list(parsed.serverPlugins),
                codePlugins: list(parsed.codePlugins),
                count: 0,
            };
            // The running version may have changed since (an update applied in code)
            if (result.server) {
                const current = this.deps.serverVersion();
                result.server = {
                    ...result.server,
                    current,
                    updateAvailable: !!current && !!result.server.latest && compareConsolePluginVersions(result.server.latest, current) > 0,
                };
            }
            result.count = countOf(result);
            return result;
        } catch {
            return undefined;
        }
    }

    private save(): void {
        const file = this.deps.file;
        if (!file) return;
        const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        try {
            mkdirSync(dirname(file), { recursive: true });
            const { checking: _c, ...rest } = this.last;
            writeFileSync(tmp, JSON.stringify(rest, null, 2));
            renameSync(tmp, file);
        } catch {
            // an unwritable data directory: the result stays in memory
        }
    }
}

function countOf(r: CliUpdatesResult): number {
    return r.consolePlugins.length + r.serverPlugins.length + r.codePlugins.length + (r.server?.updateAvailable ? 1 : 0);
}

/** What the command, the controller and the tools call on the checker; a test stub implements all of it, so a method added here fails the stub at compile time. */
export type UpdateCheckerApi = Pick<UpdateChecker, 'check' | 'checkIfDue' | 'current' | 'result'>;
