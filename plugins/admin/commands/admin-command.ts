import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    col,
    getPositionals,
    ICliCommandProcessor,
    ICliOutput,
    type QdAttentionItem,
    type QdServerPluginState,
    type IQdAttentionService,
} from '@qodalis/server-abstractions';
import { ConsoleMarketplace } from '../services/console-marketplace';
import { ADMIN_ACCESS_PERMISSION } from '../auth/auth-provider';
import { DEFAULT_HISTORY_MINUTES, MAX_HISTORY_MINUTES, StatusDeps, statusSnapshot } from '../controllers/status-controller';
import type { WsClientsDeps } from '../controllers/ws-clients-controller';
import { LOG_LEVELS, LogEntry, LogRingBuffer } from '../services/log-ring-buffer';
import { ModuleRegistry } from '../services/module-registry';
import type { QdInstalledPlugin } from '../services/package-info';
import { QueryError, parseSince } from '../services/query-time';
import { StatusSampler, summarizeStatusHistory } from '../services/status-sampler';
import { AdminRestartProcessor } from './admin-restart-command';
import { formatTable } from './format-table';
import { serverPluginProcessors } from './admin-server-plugins-command';
import { AdminPluginsDepsProcessor } from './admin-plugin-deps-command';
import type { PluginDependencyGraph } from '../services/plugin-dependency-graph';
import type { ServerPluginMarketplace } from '../services/server-plugin-marketplace';
import { normalizeLogLevel, QD_LOG_MAX_LIMIT } from '@qodalis/server-abstractions';
import type { IQdServerRestart, QdLogLevel, QdLogRecord, QdLogStore } from '@qodalis/server-abstractions';
import type { UpdateChecker } from '../services/update-checker';
import { AdminConsoleProcessor } from './admin-console-command';
import { AdminPluginsShowProcessor, MODULE_TONES } from './admin-plugin-show-command';
import { AdminUpdatesProcessor } from './admin-updates-command';
import { confirmed, json, jsonParam, yesParam } from './admin-output';
import { errorPageProcessors, type ErrorPagesCommandDeps } from './admin-error-pages-command';

export { formatTable };

/** The permission `admin logs` needs besides `admin:access` (as the log socket and event audience do). */
export const LOGS_READ_PERMISSION = 'logs:read';

/** The module of the `admin` command (`admin plugins disable` refuses it: that would disable this command). */
export const ADMIN_MODULE_NAME = 'admin';

/** What the `admin` command reads: the same services the admin routes use. */
export interface AdminCommandDeps {
    statusDeps: StatusDeps;
    sampler: StatusSampler;
    moduleRegistry: ModuleRegistry;
    logBuffer: LogRingBuffer;
    /** The log store a plugin published (`logs.store`), looked up at each run: `admin logs` reads its history from it, else from the buffer. */
    logStore?: () => QdLogStore | undefined;
    clients: WsClientsDeps;
    installedPlugins: () => ReadonlyArray<QdInstalledPlugin>;
    /** The plugins' dependency graph (`admin plugins deps`); absent: the command is not offered. */
    dependencyGraph?: () => PluginDependencyGraph;
    /** Console plugins from the marketplace (`admin console`); absent when the marketplace is off. */
    marketplace?: ConsoleMarketplace;
    /** Server plugins from the marketplace (`admin plugins search|installed|install|update|remove`). */
    serverMarketplace?: ServerPluginMarketplace;
    /** The server's restart service (`admin restart`); absent on a server without one. */
    restart?: IQdServerRestart;
    /** What this start loaded through the plugin entries (`admin plugins show`); none: the command modules only. */
    pluginStates?: () => readonly QdServerPluginState[];
    /** The update checker (`admin updates`); absent when the plugin store is off. */
    updates?: UpdateChecker;
    /** The settings of the pages the server answers itself and of maintenance (`admin maintenance`, `admin error-pages`); absent: not offered. */
    errorPages?: ErrorPagesCommandDeps;
}

/** The App lines of `admin status`: name and version, when built (the start is the Started line). */
function appEntries(app: NonNullable<ReturnType<typeof statusSnapshot>['app']>) {
    const entries: Array<{ key: string; value: string; type?: 'datetime' }> = [];
    if (app.name || app.version) entries.push({ key: 'App', value: [app.name, app.version].filter(Boolean).join(' ') });
    if (app.builtAt) entries.push({ key: 'Built', value: app.builtAt, type: 'datetime' });
    return entries;
}

export const ATTENTION_TONES = { error: 'error', warning: 'warning' } as const;

/**
 * `attention`: the items that need attention (the server's contributors: failing outside services, failing jobs,
 * the host's own), errors first. `--json`: `{ items, generatedAt }` as `GET /attention`.
 */
export class AttentionProcessor extends CliCommandProcessor {
    command = 'attention';
    readOnly = true;
    description = 'Lists what needs attention: failing outside services and jobs, and the host\'s own checks';
    module = ADMIN_MODULE_NAME;
    icon = '🛠️';
    requiredPermissions = [ADMIN_ACCESS_PERMISSION];
    parameters = [jsonParam];

    constructor(private readonly attention: () => IQdAttentionService | undefined) {
        super();
    }

    /** Output v2: a table Level (status), Title, Detail, Count (number); info `Nothing needs attention.` when empty. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        const result = (await this.attention()?.collectAsync()) ?? { items: [] as QdAttentionItem[], generatedAt: new Date().toISOString() };
        if (command.args?.json) return out.text(json(result));
        if (result.items.length === 0) return out.info('Nothing needs attention.');
        out.table(
            result.items.map((i) => [i.level, i.title, i.detail ?? '', i.count ?? '']),
            [col.status('Level', ATTENTION_TONES), col.text('Title'), col.text('Detail'), col.number('Count')],
        );
    }
}

/** `2026-11-25T10:04:05.123Z` -> `2026-11-25 10:04:05`. */
export function shortTime(iso: string): string {
    return iso.replace('T', ' ').replace(/(\.\d+)?Z$/, '');
}

/** 7384 -> `2 h 3 min`; under a minute `42 s`; from a day `3 d 4 h`. */
export function formatDuration(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    if (s < 60) return `${s} s`;
    const d = Math.floor(s / 86_400);
    const h = Math.floor((s % 86_400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d} d ${h} h`;
    return h > 0 ? `${h} h ${m} min` : `${m} min`;
}


/** A whole number flag from 1 to `max`: `fallback` when absent, an error text when invalid. */
function intArg(command: CliProcessCommand, names: string[], fallback: number, max: number, label: string): number | string {
    const raw = names.map((n) => command.args?.[n]).find((v) => v !== undefined && v !== null);
    if (raw === undefined) return fallback;
    const n = raw === true ? NaN : Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) return `Error: ${label} must be a whole number from 1 to ${max}`;
    return n;
}

const pct = (n: number) => `${n}%`;
const mb = (n: number) => `${n} MB`;

/** 512 -> `512 MB`; from 1024 MB in GB with one decimal: 16384 -> `16 GB`, 10035 -> `9.8 GB`. */
export function formatMemorySize(megabytes: number): string {
    if (megabytes < 1024) return `${Math.round(megabytes)} MB`;
    return `${Math.round((megabytes / 1024) * 10) / 10} GB`;
}

/**
 * The Memory line of `admin status`: the process, then the machine's (or the container's) use of the RAM the server
 * can use: `146 MB (process) · machine 9.8 GB of 16 GB used (61%)`, `... · container 300 MB of 512 MB used (59%)`.
 * Only the process memory when the total is unknown; the total alone when the use is.
 */
export function formatMemoryLine(status: { memoryUsageMb: number; systemMemoryTotalMb: number | null; systemMemoryUsedMb: number | null; memoryLimited: boolean | null }): string {
    const total = status.systemMemoryTotalMb;
    if (total === null || total <= 0) return mb(status.memoryUsageMb);
    const scope = status.memoryLimited ? 'container' : 'machine';
    const used = status.systemMemoryUsedMb;
    const system =
        used === null
            ? `${scope}${status.memoryLimited ? ' limit' : ''} ${formatMemorySize(total)}`
            : `${scope} ${formatMemorySize(used)} of ${formatMemorySize(total)} used (${Math.round((used / total) * 100)}%)`;
    return `${mb(status.memoryUsageMb)} (process) · ${system}`;
}

class AdminStatusProcessor extends CliCommandProcessor {
    command = 'status';
    readOnly = true;
    description = 'Shows the server status: version, uptime, platform, memory, CPU, connections; --history summarizes the recent samples';
    parameters = [
        new CliCommandParameterDescriptor('history', 'Summarize the samples of the last minutes instead (count, min/avg/max memory and CPU)', false, 'boolean'),
        new CliCommandParameterDescriptor('minutes', `With --history: how many minutes back (1-${MAX_HISTORY_MINUTES}, default ${DEFAULT_HISTORY_MINUTES})`, false, 'number'),
        jsonParam,
    ];
    examples = [
        { command: 'admin status', description: 'The status now' },
        { command: 'admin status --history --minutes 15', description: 'Memory and CPU over the last 15 minutes' },
    ];

    constructor(private readonly deps: AdminCommandDeps) {
        super();
    }

    /**
     * Output v2: one typed key-value (uptime as a duration, start as a datetime, commands and jobs as numbers,
     * features as tags) and the actions History and Logs; `--history` a typed key-value of the samples.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        if (command.args?.history) return this.history(command, out);
        if (command.args?.minutes !== undefined) {
            out.error('Error: --minutes goes with --history');
            return 1;
        }
        const status = statusSnapshot(this.deps.statusDeps, this.deps.sampler);
        const server = this.deps.installedPlugins()[0];
        if (command.args?.json) {
            out.text(json({ server: server ? { id: server.id, version: server.version ?? null } : null, ...status }));
            return 0;
        }
        out.keyValue([
            ...(status.app ? appEntries(status.app) : []),
            { key: 'Server', value: server ? `${server.id}${server.version ? ` ${server.version}` : ''}` : 'unknown' },
            { key: 'Platform', value: `${status.platform} ${status.platformVersion} (${status.os})` },
            { key: 'Uptime', value: Math.max(0, Math.floor(status.uptimeSeconds)) * 1000, type: 'duration' },
            { key: 'Started', value: status.startedAt, type: 'datetime' },
            { key: 'Memory', value: formatMemoryLine(status) },
            { key: 'CPU', value: status.cpuUsagePercent === null ? 'n/a' : pct(status.cpuUsagePercent) },
            { key: 'Connections', value: `${status.activeWsConnections} WebSocket, ${status.activeShellSessions} shell` },
            { key: 'Commands', value: status.registeredCommands, type: 'number' },
            { key: 'Jobs', value: status.registeredJobs, type: 'number' },
            { key: 'Features', value: [...status.enabledFeatures], type: 'tags' },
        ]);
        out.actions([
            { label: 'History', command: 'admin status --history' },
            { label: 'Logs', command: 'admin logs' },
        ]);
        return 0;
    }

    private history(command: CliProcessCommand, out: ICliOutput): number {
        const minutes = intArg(command, ['minutes'], DEFAULT_HISTORY_MINUTES, MAX_HISTORY_MINUTES, '--minutes');
        if (typeof minutes === 'string') {
            out.error(minutes);
            return 1;
        }
        const samples = this.deps.sampler.history(minutes);
        const summary = summarizeStatusHistory(samples);
        if (command.args?.json) {
            out.text(json({ minutes, intervalSeconds: this.deps.sampler.intervalSeconds, ...summary }));
            return 0;
        }
        if (summary.count === 0) {
            out.info(`No status samples in the last ${minutes} min.`);
            return 0;
        }
        const r = (x: { min: number; avg: number; max: number }, unit: (n: number) => string) => `min ${unit(x.min)}  avg ${unit(x.avg)}  max ${unit(x.max)}`;
        out.heading(`Last ${minutes} min`, { level: 2, icon: 'clock' });
        out.keyValue([
            { key: 'Samples', value: summary.count, type: 'number' },
            { key: 'Interval', value: this.deps.sampler.intervalSeconds * 1000, type: 'duration' },
            { key: 'From', value: summary.from!, type: 'datetime' },
            { key: 'To', value: summary.to!, type: 'datetime' },
            { key: 'Memory', value: r(summary.memoryMb!, mb) },
            { key: 'CPU', value: summary.cpuPercent ? r(summary.cpuPercent, pct) : 'n/a' },
            { key: 'Peak', value: `${summary.maxWsConnections} WebSocket, ${summary.maxShellSessions} shell` },
        ]);
        return 0;
    }
}

class AdminPluginsListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    aliases = ['ls'];
    description = 'Lists the command modules: id, name, version, enabled or disabled, commands';
    parameters = [jsonParam];

    constructor(private readonly registry: ModuleRegistry) {
        super();
    }

    /** Output v2: a table ID, Name, Version, Status (enabled/disabled), Commands (number); each row opens `admin plugins show <id>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        const modules = this.registry.list();
        if (command.args?.json) return out.text(json(modules));
        if (modules.length === 0) return out.info('No command modules registered.');
        out.table(
            modules.map((m) => [m.id, m.name, m.version || '-', m.enabled ? 'enabled' : 'disabled', m.processorCount]),
            [col.text('ID'), col.text('Name'), col.text('Version'), col.status('Status', MODULE_TONES), col.number('Commands')],
            { rowCommand: modules.map((m) => `admin plugins show ${m.id}`) },
        );
    }
}

class AdminPluginsSwitchProcessor extends CliCommandProcessor {
    command: string;
    description: string;
    acceptsValue = true;
    valueRequired = true;
    parameters: CliCommandParameterDescriptor[];

    constructor(
        private readonly registry: ModuleRegistry,
        private readonly enable: boolean,
    ) {
        super();
        this.readOnly = false;
        this.command = enable ? 'enable' : 'disable';
        this.description = enable
            ? 'Enables a command module (its commands run again)'
            : 'Disables a command module after a confirm (--yes skips it): its commands are refused until it is enabled';
        this.parameters = enable ? [jsonParam] : [yesParam('Disable'), jsonParam];
        this.examples = [{ command: `admin plugins ${this.command} weather`, description: `${enable ? 'Enable' : 'Disable'} the weather module` }];
    }

    /**
     * Output v2: success `Enabled|Disabled <id> (<n> command(s)).`, or info `<id> is already enabled|disabled.`;
     * disable asks `Disable <id>? Its <n> command(s) is|are refused until it is enabled again.` (flag `yes`, also `-y`).
     * `--json`: the module after the change (as `POST /plugins/:id/toggle`) with `changed`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const words = getPositionals(command);
        if (words.length !== 1) {
            out.error(`Error: name one module: admin plugins ${this.command} <id> (admin plugins lists them)`);
            return 1;
        }
        const id = words[0];
        const target = this.registry.getById(id);
        if (!target) {
            out.error(`Error: unknown module: ${id} (admin plugins lists them)`);
            return 1;
        }
        if (!this.enable && target.id === ADMIN_MODULE_NAME) {
            out.error('Error: the admin module cannot be disabled from the terminal: it would disable this command');
            return 1;
        }
        const n = target.processorCount;
        const commands = `${n} command${n === 1 ? '' : 's'}`;
        if (!this.enable && target.enabled && !(await confirmed(out, command, `Disable ${target.id}? Its ${commands} ${n === 1 ? 'is' : 'are'} refused until it is enabled again.`))) {
            out.info('Not disabled.');
            return 0;
        }
        const result = this.registry.setEnabled(id, this.enable)!;
        if (command.args?.json) {
            out.text(json({ ...result.module, changed: result.changed }));
            return 0;
        }
        const state = this.enable ? 'enabled' : 'disabled';
        if (!result.changed) out.info(`${result.module.id} is already ${state}.`);
        else out.success(`${this.enable ? 'Enabled' : 'Disabled'} ${result.module.id} (${commands}).`);
        return 0;
    }
}

class AdminPluginsProcessor extends CliCommandProcessor {
    command = 'plugins';
    readOnly = true;
    aliases = ['modules'];
    description =
        'Plugins and command modules: list them, show one, enable or disable one; plugin dependencies (deps); server plugins from the plugin store: search, info, installed, install, update, remove';
    processors: ICliCommandProcessor[];
    parameters = [jsonParam];
    private readonly list: AdminPluginsListProcessor;

    constructor(deps: AdminCommandDeps) {
        super();
        const registry = deps.moduleRegistry;
        this.list = new AdminPluginsListProcessor(registry);
        this.processors = [
            this.list,
            new AdminPluginsShowProcessor({
                registry,
                states: deps.pluginStates ?? (() => []),
                dependencyGraph: deps.dependencyGraph,
                serverMarketplace: deps.serverMarketplace,
                canRestart: !!deps.restart,
            }),
            new AdminPluginsSwitchProcessor(registry, true),
            new AdminPluginsSwitchProcessor(registry, false),
        ];
        if (deps.dependencyGraph) this.processors.push(new AdminPluginsDepsProcessor(deps.dependencyGraph));
        if (deps.serverMarketplace) this.processors.push(...serverPluginProcessors(deps.serverMarketplace, !!deps.restart));
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        return this.list.handleOutputAsync(command, out);
    }
}

class AdminClientsProcessor extends CliCommandProcessor {
    command = 'clients';
    readOnly = true;
    description = 'Lists the connected WebSocket clients: id, type, connected since, address';
    /** Identity and network details of whoever is connected: the same permission as `GET /events/connections`. */
    requiredPermissions = ['events:admin'];
    parameters = [jsonParam];

    constructor(private readonly clients: WsClientsDeps) {
        super();
    }

    /** Output v2: an info line `<n> client(s)`, a table ID, Type, Connected (datetime), Address. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        const clients = this.clients.getClients();
        if (command.args?.json) return out.text(json(clients));
        if (clients.length === 0) return out.info('No WebSocket clients connected.');
        out.info(`${clients.length} client(s)`);
        out.table(
            clients.map((c) => [c.id, c.type, c.connectedAt, c.remoteAddress || '-']),
            [col.text('ID'), col.text('Type'), col.datetime('Connected'), col.text('Address')],
        );
    }
}

/** One entry as a line of `admin logs`: time, level, [source], message. */
export function formatLogLine(entry: LogEntry): string {
    return `${shortTime(entry.timestamp)} ${entry.level.padEnd(5)} ${entry.source ? `[${entry.source}] ` : ''}${entry.message}`;
}

const MAX_LOG_LINES = 1000;

/** The newest `limit` entries of a log store, oldest first, read in pages of at most 500 (the store answers newest first). */
async function newestFromStore(
    store: QdLogStore,
    filters: { level?: string; search?: string; service?: string; from?: Date },
    limit: number,
): Promise<{ entries: QdLogRecord[]; total: number | null; hasMore: boolean }> {
    const levels = (filters.level ?? '').split(',').map((l) => normalizeLogLevel(l)).filter((l): l is QdLogLevel => !!l);
    const entries: QdLogRecord[] = [];
    let total: number | null = null;
    let hasMore = false;
    while (entries.length < limit) {
        const page = await store.query({
            levels,
            search: filters.search,
            service: filters.service,
            from: filters.from,
            limit: Math.min(QD_LOG_MAX_LIMIT, limit - entries.length),
            offset: entries.length,
        });
        total = page.total;
        hasMore = page.hasMore;
        entries.push(...page.entries);
        if (page.entries.length === 0 || !page.hasMore) break;
    }
    return { entries: entries.reverse(), total, hasMore };
}

/** Tones of the log levels. */
export const LOG_LEVEL_TONES = { DEBUG: 'muted', INFO: 'info', WARN: 'warning', ERROR: 'error' } as const;
const LEVEL_NAMES = new Set<string>(LOG_LEVELS);

class AdminLogsProcessor extends CliCommandProcessor {
    command = 'logs';
    readOnly = true;
    description = 'Shows the latest server log entries (oldest first), filtered by level, text, source and time';
    requiredPermissions = [LOGS_READ_PERMISSION];
    parameters = [
        new CliCommandParameterDescriptor('level', 'Only these levels, comma-separated: debug, info, warn, error', false, 'string'),
        new CliCommandParameterDescriptor('search', 'Only entries with this text in the message or the source (case-insensitive)', false, 'string'),
        new CliCommandParameterDescriptor('service', 'Only entries of this source', false, 'string'),
        new CliCommandParameterDescriptor('since', 'Only entries since a duration ago (30s, 5m, 1h, 7d) or an ISO 8601 date', false, 'string'),
        new CliCommandParameterDescriptor('limit', `How many entries (1-${MAX_LOG_LINES}, default 50)`, false, 'number', ['n'], 50),
        jsonParam,
    ];
    examples = [
        { command: 'admin logs', description: 'The last 50 entries' },
        { command: 'admin logs --level warn,error --since 1h', description: 'Warnings and errors of the last hour' },
        { command: 'admin logs --search timeout -n 200', description: 'The last 200 entries mentioning timeout' },
    ];

    constructor(private readonly logBuffer: LogRingBuffer, private readonly logStore: () => QdLogStore | undefined = () => undefined) {
        super();
    }

    /**
     * Output v2: `Last <n> of <total> entries` (info) when there are more, then a table Time (datetime), Level (status),
     * Source, Message, oldest first. Exit 1 for a bad argument.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const fail = (message: string) => {
            out.error(message);
            return 1;
        };
        const limit = intArg(command, ['limit', 'n'], 50, MAX_LOG_LINES, '--limit');
        if (typeof limit === 'string') return fail(limit);
        const text = (name: string): string | undefined | Error => {
            const v = command.args?.[name];
            if (v === undefined || v === null) return undefined;
            if (v === true || String(v).trim() === '') return new Error(`Error: --${name} needs a value`);
            return String(v).trim();
        };
        const level = text('level');
        const search = text('search');
        const service = text('service');
        const sinceText = text('since');
        for (const v of [level, search, service, sinceText]) if (v instanceof Error) return fail(v.message);
        if (typeof level === 'string') {
            const bad = level.split(',').map((l) => l.trim().toUpperCase()).filter((l) => l && !LEVEL_NAMES.has(l === 'WARNING' ? 'WARN' : l));
            if (bad.length) return fail(`Error: unknown level ${bad.map((b) => b.toLowerCase()).join(', ')} (debug, info, warn, error)`);
        }
        let since: Date | undefined;
        if (typeof sinceText === 'string') {
            try {
                since = parseSince(sinceText, '--since');
            } catch (err) {
                if (err instanceof QueryError) return fail(`Error: ${err.message}`);
                throw err;
            }
        }
        const levels = typeof level === 'string' ? level.replace(/\bwarning\b/gi, 'warn') : undefined;
        const filters = { level: levels, search: search as string | undefined, service: service as string | undefined, from: since };
        // The newest `limit` entries, oldest first (like tail)
        let total: number | null;
        let entries: Array<Pick<LogEntry, 'timestamp' | 'level' | 'source' | 'message'>>;
        let hasMore = false;
        const store = this.logStore();
        if (store) {
            try {
                ({ entries, total, hasMore } = await newestFromStore(store, filters, limit));
            } catch (err) {
                return fail(`The log store (${store.name}) is unavailable: ${err instanceof Error ? err.message : String(err)}`);
            }
        } else {
            const counted = this.logBuffer.query({ ...filters, limit: 0 });
            total = counted.total;
            entries = this.logBuffer.query({ ...filters, limit, offset: Math.max(0, counted.total - limit) }).entries;
        }
        if (command.args?.json) {
            out.text(json({ entries, total }));
            return 0;
        }
        if (entries.length === 0) {
            out.info('No log entries match.');
            return 0;
        }
        if (total !== null && total > entries.length) out.info(`Last ${entries.length} of ${total} entries`);
        else if (total === null && hasMore) out.info(`Last ${entries.length} entries`);
        out.table(
            entries.map((e) => [e.timestamp, e.level, e.source || '-', e.message]),
            [col.datetime('Time'), col.status('Level', LOG_LEVEL_TONES), col.text('Source'), col.text('Message')],
        );
        return 0;
    }
}

/**
 * `admin`: `status [--history]`, `plugins [list|show|enable|disable <id>|deps|search|info|installed|install|update|remove]`,
 * `clients`, `logs [...]`, `restart [status]`, `updates [check]`, `console [list|search|info|config|install|update|remove]`
 * Needs `admin:access` on a protected server; `logs` also `logs:read`,
 * `console install|update|remove` also `console:install`. Server settings are the core `config` command.
 */
export class CliAdminCommandProcessor extends CliCommandProcessor {
    command = 'admin';
    description = 'Server administration: status, plugins and command modules, WebSocket clients, logs, restart, updates, Console plugins';
    module = ADMIN_MODULE_NAME;
    icon = '🛠️';
    requiredPermissions = [ADMIN_ACCESS_PERMISSION];
    processors: ICliCommandProcessor[];
    private readonly status: AdminStatusProcessor;

    constructor(deps: AdminCommandDeps) {
        super();
        this.status = new AdminStatusProcessor(deps);
        this.processors = [this.status, new AdminPluginsProcessor(deps), new AdminClientsProcessor(deps.clients), new AdminLogsProcessor(deps.logBuffer, deps.logStore)];
        if (deps.marketplace) this.processors.push(new AdminConsoleProcessor(deps.marketplace));
        if (deps.restart) this.processors.push(new AdminRestartProcessor(deps.restart));
        if (deps.updates) this.processors.push(new AdminUpdatesProcessor(deps.updates));
        if (deps.errorPages) this.processors.push(...errorPageProcessors(deps.errorPages));
    }

    /** `admin` alone: the status. */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.status.handleOutputAsync(command, out);
    }
}
