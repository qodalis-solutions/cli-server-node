/**
 * The entry point of the reports plugin (`qodalis.entry`, `builder.addPlugin`): reports defined once (data from the data
 * explorer or code, parameters, stats, tables and charts), viewed in the Console's Reports page, exported (CSV, JSON, HTML,
 * SVG; XLSX and PDF with their plugins) and sent on a schedule. With a `database` setting it keeps definitions, runs,
 * schedules and favorites in that database of the databases plugin; without one, in memory. The jobs plugin runs the
 * schedules, the messaging plugin delivers them, the data explorer service reads the data. Other plugins add reports
 * through the shared `reports` service (`context.provide('reports', service)`).
 */
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { isAbsolute, join, resolve } from 'path';
import { DATA_EXPLORER_SERVICE, addConfigHints, type CliConfigSettingDefinition, type CliPluginContext, type CliPluginEntryInfo, type CliPluginEntryResult, type ICliDataExplorerService } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { CliReportsBuilder, REPORTS_DEFINITIONS_PREFIX, REPORTS_DEFINITION_SOURCES_PREFIX, REPORTS_PROVIDERS_PREFIX } from './builder';
import { definitionDirectory, definitionFiles, definitionUrl, sanitizeSourceId } from './definition-sources';
import type { ICliReports, IReportDataProvider, IReportDefinitionSource, IReportExporter, ReportDataSourceHandler, ReportDefinitionMode } from './model';
import type { ICliReportDelivery } from './records';
import { DEFAULT_SETTINGS, type ReportsJobScheduler, type ReportsMessaging, type SettingsSources } from './service';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = {
    id: 'reports',
    package: '@qodalis/cli-server-plugin-reports',
    title: 'Reports',
    icon: '📊',
    optional: { jobs: '*', messaging: '*', 'data-explorer': '*' },
    provides: ['reports'],
};

/** After the databases, jobs, audit and users plugins whose database, scheduler and reports it uses (the Console modules are 70+). */
export const order = 70;

/** Its settings (code options of the same keys are their defaults). */
export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps definitions, runs, schedules and favorites; empty: the default SQL connection; None: in memory (lost on a restart)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'maxRows', label: 'Max rows', description: 'Rows per dataset; more and the dataset is marked truncated', type: 'number', default: 50000, validation: { min: 1, max: 1000000 } },
    { key: 'timeoutSeconds', label: 'Timeout seconds', description: 'Time limit of one run (every dataset shares it)', type: 'number', default: 60, validation: { min: 1, max: 3600 } },
    { key: 'runRetentionDays', label: 'Run retention days', description: 'Stored runs and their files are deleted after this many days', type: 'number', default: 30, validation: { min: 1, max: 3650 } },
    { key: 'filesDir', label: 'Files directory', description: 'Where export files are kept; empty: <dataDir>/reports/files', type: 'string', default: '', requiresRestart: true, validation: { max: 500 } },
    { key: 'definitionFiles', label: 'Definition files', description: 'Paths or globs (*, **) of JSON report definitions, relative to the server data directory; reports are reloaded when the files change', type: 'string[]', default: [], validation: { max: 100 } },
    { key: 'definitionDirectory', label: 'Definition directory', description: 'A directory whose *.json files are report definitions (relative to the server data directory); empty: none', type: 'string', default: '', validation: { max: 500 } },
    { key: 'definitionUrls', label: 'Definition URLs', description: 'https URLs of report definitions, refreshed every 15 minutes (no local or private addresses)', type: 'string[]', default: [], validation: { max: 50 } },
    { key: 'definitionUrlToken', label: 'Definition URL token', description: 'Sent as Authorization: Bearer to the definition URLs', type: 'secret', default: '', validation: { max: 500 } },
    { key: 'definitionMode', label: 'Definition mode', description: 'code: the reports of these sources are read-only and follow the source; seed: new ids are imported once as editable reports', type: 'enum', default: 'code', validation: { options: ['code', 'seed'] } },
    { key: 'linkSecret', label: 'Link secret', description: 'HMAC key of download links; empty: generated once and kept in the plugin state', type: 'string', default: '', sensitive: true, validation: { max: 200 } },
];

/** Form of the settings: groups, the token with the definition URLs, the mode with any definition source, units and placeholders (keys and stored values unchanged). */
addConfigHints(settings, {
    database: { group: 'Storage' },
    maxRows: { group: 'Storage', unit: 'rows' },
    timeoutSeconds: { group: 'Storage', unit: 'seconds' },
    runRetentionDays: { group: 'Storage', unit: 'days' },
    filesDir: { group: 'Storage', placeholder: '/var/data/reports' },
    definitionFiles: { group: 'Definitions', placeholder: 'reports/*.json' },
    definitionDirectory: { group: 'Definitions', placeholder: 'reports' },
    definitionUrls: { group: 'Definitions', placeholder: 'https://example.com/reports/sales.json' },
    definitionUrlToken: { group: 'Definitions', visibleWhen: { key: 'definitionUrls', notEmpty: true } },
    definitionMode: {
        group: 'Definitions',
        visibleWhen: { key: 'definitionFiles', anyOf: [{ key: 'definitionFiles', notEmpty: true }, { key: 'definitionDirectory', notEmpty: true }, { key: 'definitionUrls', notEmpty: true }] },
    },
    linkSecret: { group: 'Links' },
});
/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps definitions, runs, schedules and favorites; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

/** The HMAC key kept in the plugin's own data directory (generated once). */
function storedSecret(dir: string): string {
    const file = join(dir, 'link-secret');
    try {
        if (existsSync(file)) {
            const value = readFileSync(file, 'utf8').trim();
            if (value) return value;
        }
        mkdirSync(dir, { recursive: true });
        const value = randomBytes(32).toString('hex');
        writeFileSync(file, value, { mode: 0o600 });
        return value;
    } catch {
        return randomBytes(32).toString('hex');
    }
}

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    // A change of a definition setting rebuilds the sources (set once the service exists)
    let onDefinitionSettings: (() => void) | undefined;
    const apply = () => onDefinitionSettings?.();
    const withApply = (context.connections ? settings : legacySettings).map((s) => (s.key.startsWith('definition') ? { ...s, apply } : s));
    const provider = await context.settings({ title: 'Reports', description: 'Reports: data, parameters, charts, exports and schedules', settings: withApply });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const number = (key: string, fallback: number) => {
        const n = Number(provider.value('settings', key));
        return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const list = (key: string): string[] => {
        const v = provider.value('settings', key);
        return (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).map((x) => String(x).trim()).filter(Boolean);
    };
    // The sources the settings describe; relative paths are relative to the server's data directory (a store install has no code)
    const settingsSources = (): SettingsSources => {
        const files = list('definitionFiles');
        const dir = text('definitionDirectory');
        const urls = list('definitionUrls');
        const token = text('definitionUrlToken');
        const mode: ReportDefinitionMode = text('definitionMode') === 'seed' ? 'seed' : 'code';
        const sources: IReportDefinitionSource[] = [];
        if (files.length) sources.push(definitionFiles(files, { id: 'settings.files', title: 'definition files', mode, baseDir: context.serverDataDir }));
        if (dir) sources.push(definitionDirectory(isAbsolute(dir) ? dir : resolve(context.serverDataDir, dir), { id: 'settings.directory', title: 'definition directory', mode, baseDir: context.serverDataDir }));
        const used = new Set<string>();
        for (const url of urls) {
            let host = 'url';
            try {
                host = new URL(url).hostname;
            } catch {
                // reported by the source when it loads
            }
            let id = `settings.url.${sanitizeSourceId(host)}`;
            for (let n = 2; used.has(id); n++) id = `settings.url.${sanitizeSourceId(host)}-${n}`.slice(0, 64);
            used.add(id);
            sources.push(definitionUrl(url, { id, mode, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) }));
        }
        return { signature: JSON.stringify([files, dir, urls, token, mode]), sources };
    };
    const builder = new CliReportsBuilder().stateDir(context.dataDir).useSettingsSources(settingsSources);
    // The connection the setting names (empty: the default SQL one; none: no database); a server without connections reads the old name
    const named = text('database');
    const chosen = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const databases = chosen ? context.services.get<CliDatabases>('databases') : undefined;
    if (chosen && !databases) {
        if (named) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before reports, or empty the database setting');
        context.logger.warn('reports: the databases plugin is not loaded: reports stay in memory');
    }
    const database = databases ? chosen : '';
    if (database && databases) {
        builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    }
    // Configured, else the database store shares one between the processes; the in-memory store keeps one in the state directory
    const configuredSecret = text('linkSecret');
    if (configuredSecret) builder.linkSecret(configuredSecret);
    else if (!database) builder.linkSecret(storedSecret(context.dataDir));
    builder
        .useSettings(() => ({ maxRows: number('maxRows', DEFAULT_SETTINGS.maxRows), timeoutSeconds: number('timeoutSeconds', DEFAULT_SETTINGS.timeoutSeconds), runRetentionDays: number('runRetentionDays', DEFAULT_SETTINGS.runRetentionDays) }))
        .filesDir(text('filesDir') || join(context.serverDataDir, 'reports', 'files'))
        .useDataExplorer(() => context.services.get<ICliDataExplorerService>(DATA_EXPLORER_SERVICE))
        .useMessaging(() => context.services.get<ReportsMessaging>('messaging'))
        .useFileReader(() => {
            const storage = context.builder.fileStorageProvider as { readFile(path: string): Promise<string> } | undefined;
            return storage ? (path: string) => storage.readFile(path) : undefined;
        })
        .useServices(() => ({ get: (name: string) => context.services.get(name), has: (name: string) => context.services.has(name) }) as unknown as Record<string, unknown>)
        .useJobs(context.services.get<ReportsJobScheduler>('jobs.scheduler'))
        .setAudit((entry) => context.audit(entry))
        .setLogger(context.logger);
    if (typeof context.options.publicBaseUrl === 'string') builder.publicBaseUrl(context.options.publicBaseUrl);
    if (context.options.background === false) builder.background(false);
    if (context.options.delivery) builder.useDelivery(context.options.delivery as ICliReportDelivery);
    for (const [id, handler] of Object.entries((context.options.dataSources as Record<string, ReportDataSourceHandler> | undefined) ?? {})) builder.addDataSource(id, handler);
    for (const exporter of (context.options.exporters as IReportExporter[] | undefined) ?? []) builder.addExporter(exporter);
    for (const report of (context.options.reports as Array<Parameters<ICliReports['add']>[0]> | undefined) ?? []) builder.addReport(report);
    // Plugins that loaded before reports share a registration function; the ones after it use the shared service
    // (`names` lists what is shared under a prefix; a services object without it only has the plugins this package ships)
    const shared = (prefix: string, known: string[]): string[] => [...new Set([...known.map((id) => `${prefix}${id}`), ...((context.services as { names?(prefix: string): string[] }).names?.(prefix) ?? [])])];
    for (const name of shared(REPORTS_DEFINITIONS_PREFIX, ['jobs', 'audit', 'users'])) {
        const register = context.services.get<(reports: ICliReports) => void>(name);
        if (typeof register === 'function') builder.onStart((reports) => register(reports));
    }
    // Data providers other plugins share as `reports.providers:<providerId>`: the provider, or a function taking `ICliReports` that returns it
    for (const name of shared(REPORTS_PROVIDERS_PREFIX, [])) {
        const value = context.services.get<IReportDataProvider | ((reports: ICliReports) => IReportDataProvider | void)>(name);
        if (typeof value === 'function') builder.onStart((reports) => {
            const provider = value(reports);
            if (provider) reports.addDataProvider(provider);
        });
        else if (value && typeof value === 'object') builder.onStart((reports) => reports.addDataProvider(value));
    }
    // Definition sources other plugins share as `reports.definitionSources:<sourceId>`: the source, or a function taking `ICliReports` that returns it
    for (const name of shared(REPORTS_DEFINITION_SOURCES_PREFIX, [])) {
        const value = context.services.get<IReportDefinitionSource | ((reports: ICliReports) => IReportDefinitionSource | void)>(name);
        if (typeof value === 'function') builder.onStart((reports) => {
            const source = value(reports);
            if (source) reports.addDefinitionSource(source);
        });
        else if (value && typeof value === 'object') builder.addDefinitionSource(value);
    }
    for (const source of (context.options.definitionSources as IReportDefinitionSource[] | undefined) ?? []) builder.addDefinitionSource(source);
    for (const provider of (context.options.dataProviders as IReportDataProvider[] | undefined) ?? []) builder.addDataProvider(provider);
    const configure = context.options.configure as ((builder: CliReportsBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    await result.ready;
    onDefinitionSettings = () => void result.service.refreshSettingsSources().catch((err) => context.logger?.warn?.(`reports: definition settings: ${err instanceof Error ? err.message : String(err)}`));
    if (typeof context.provide === 'function') context.provide('reports', result.service);
    else context.services.set('reports', result.service);
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('reports', () => result.dispose());
    return result;
}
