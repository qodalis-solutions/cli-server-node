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
import { join } from 'path';
import { DATA_EXPLORER_SERVICE, type CliConfigSettingDefinition, type CliPluginContext, type CliPluginEntryInfo, type CliPluginEntryResult, type ICliDataExplorerService } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { CliReportsBuilder, REPORTS_DEFINITIONS_PREFIX, REPORTS_PROVIDERS_PREFIX } from './builder';
import type { ICliReports, IReportDataProvider, IReportExporter, ReportDataSourceHandler } from './model';
import type { ICliReportDelivery } from './records';
import { DEFAULT_SETTINGS, type ReportsJobScheduler, type ReportsMessaging } from './service';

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
    { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps definitions, runs, schedules and favorites; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } },
    { key: 'maxRows', label: 'Max rows', description: 'Rows per dataset; more and the dataset is marked truncated', type: 'number', default: 50000, validation: { min: 1, max: 1000000 } },
    { key: 'timeoutSeconds', label: 'Timeout seconds', description: 'Time limit of one run (every dataset shares it)', type: 'number', default: 60, validation: { min: 1, max: 3600 } },
    { key: 'runRetentionDays', label: 'Run retention days', description: 'Stored runs and their files are deleted after this many days', type: 'number', default: 30, validation: { min: 1, max: 3650 } },
    { key: 'filesDir', label: 'Files directory', description: 'Where export files are kept; empty: <dataDir>/reports/files', type: 'string', default: '', requiresRestart: true, validation: { max: 500 } },
    { key: 'linkSecret', label: 'Link secret', description: 'HMAC key of download links; empty: generated once and kept in the plugin state', type: 'string', default: '', sensitive: true, validation: { max: 200 } },
];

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
    const provider = await context.settings({ title: 'Reports', description: 'Reports: data, parameters, charts, exports and schedules', settings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const number = (key: string, fallback: number) => {
        const n = Number(provider.value('settings', key));
        return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const builder = new CliReportsBuilder();
    const database = text('database');
    if (database) {
        const databases = context.services.get<CliDatabases>('databases');
        if (!databases) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before reports, or empty the database setting');
        builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    }
    builder
        .useSettings(() => ({ maxRows: number('maxRows', DEFAULT_SETTINGS.maxRows), timeoutSeconds: number('timeoutSeconds', DEFAULT_SETTINGS.timeoutSeconds), runRetentionDays: number('runRetentionDays', DEFAULT_SETTINGS.runRetentionDays) }))
        .filesDir(text('filesDir') || join(context.serverDataDir, 'reports', 'files'))
        .linkSecret(text('linkSecret') || storedSecret(context.dataDir))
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
    for (const provider of (context.options.dataProviders as IReportDataProvider[] | undefined) ?? []) builder.addDataProvider(provider);
    const configure = context.options.configure as ((builder: CliReportsBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    await result.ready;
    if (typeof context.provide === 'function') context.provide('reports', result.service);
    else context.services.set('reports', result.service);
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('reports', () => result.dispose());
    return result;
}
