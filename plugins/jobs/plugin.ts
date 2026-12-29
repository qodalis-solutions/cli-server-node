/**
 * The entry point of the jobs plugin installed at runtime (`qodalis.entry`): the job scheduler, its API
 * (`/api/v1/qcli/jobs`), the `jobs_*` MCP tools and the Console's Jobs page, and jobs defined at runtime (the Console,
 * API, terminal and files: `/api/v1/qcli/jobs/definitions`). Run history retention is the scheduler's own `jobs` config
 * provider; the settings of runtime jobs are the provider `jobs-definitions`. Jobs come from other plugins, the host's code,
 * the Console and files; run history is in memory (a storage provider needs the host's code).
 */
import { isAbsolute, resolve } from 'path';
import { addConfigHints, type CliConfigSettingDefinition, type CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { CliJobsBuilder } from './cli-jobs-builder';
import { jobDirectory, jobFiles, type IJobDefinitionSource } from './definitions/files';
import { registerJobsReports, type ShippedReports } from './reports';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = { id: 'jobs', package: '@qodalis/cli-server-plugin-jobs', title: 'Jobs', icon: '⏱️', optional: { databases: '*' } };

export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps the definitions of jobs defined at runtime; empty: the default SQL connection; None: a JSON file in the server data directory',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'definitionFiles', label: 'Definition files', description: 'Paths or globs (*, **) of *.job.yaml files, relative to the server data directory; jobs are reloaded when the files change', type: 'string[]', default: [], validation: { max: 100 } },
    { key: 'definitionDirectory', label: 'Definition directory', description: 'A directory whose *.job.yaml files are jobs (relative to the server data directory); empty: none', type: 'string', default: '', validation: { max: 500 } },
    { key: 'httpAllowedHosts', label: 'HTTP allowed hosts', description: 'Host names an HTTP job may call (entries may start with *.); empty: any public host', type: 'string[]', default: [], validation: { max: 100 } },
];

/** Form of the settings: groups and placeholders (keys and stored values unchanged). */
addConfigHints(settings, {
    database: { group: 'Storage' },
    definitionFiles: { group: 'Definitions', placeholder: 'jobs/*.job.yaml' },
    definitionDirectory: { group: 'Definitions', placeholder: 'jobs' },
    httpAllowedHosts: { group: 'Limits', placeholder: '*.example.com' },
});
/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps the definitions of jobs defined at runtime; empty: a JSON file in the server data directory', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    // A change of a definition setting rebuilds the sources made from the settings (set once the plugin is built)
    let onDefinitionSettings: (() => void) | undefined;
    const apply = () => onDefinitionSettings?.();
    const withApply = (context.connections ? settings : legacySettings).map((s) => (s.key.startsWith('definition') ? { ...s, apply } : s));
    const provider = await context.settings({ id: 'jobs-definitions', title: 'Job definitions', description: 'Jobs defined at runtime: where they are kept, job files and HTTP hosts', settings: withApply });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const list = (key: string): string[] => {
        const v = provider.value('settings', key);
        return (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).map((x) => String(x).trim()).filter(Boolean);
    };
    const builder = new CliJobsBuilder().setLogger(context.logger).setHttpAllowedHosts(() => list('httpAllowedHosts')).setAudit((entry) => context.audit(entry));
    // The connection the setting names (empty: the default SQL one; none: no database); a server without connections reads the old name
    const named = text('database');
    const chosen = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const databases = chosen ? context.services.get<CliDatabases>('databases') : undefined;
    if (chosen && !databases) {
        if (named) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before jobs, or empty the database setting');
        context.logger.warn('jobs: the databases plugin is not loaded: job definitions stay in a file');
    }
    const database = databases ? chosen : '';
    if (database && databases) {
        builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    } else {
        builder.setDataDir(context.serverDataDir);
    }
    // The sources the settings describe: paths are relative to the server's data directory, and a bad file never stops the server
    builder.setSettingsSources(() => {
        const files = list('definitionFiles');
        const dir = text('definitionDirectory');
        const sources: IJobDefinitionSource[] = [];
        if (files.length) sources.push(jobFiles(files, { id: 'settings.files', title: 'definition files', failOnError: false, baseDir: context.serverDataDir }));
        if (dir) sources.push(jobDirectory(isAbsolute(dir) ? dir : resolve(context.serverDataDir, dir), { id: 'settings.directory', title: 'definition directory', failOnError: false, baseDir: context.serverDataDir }));
        return { signature: JSON.stringify([files, dir]), sources };
    });
    const optionFiles = context.options.jobFiles;
    if (Array.isArray(optionFiles) && optionFiles.length) builder.addJobFiles(optionFiles.map(String));
    const configure = context.options.configure as ((builder: CliJobsBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build(context.eventBus);
    result.setServices(context.services);
    result.setNotifications(context.notifications);
    onDefinitionSettings = () => void result.sources.refreshSettingsSources().catch((err) => context.logger.warn(`jobs: definition settings: ${String(err)}`));
    // Reports for the reports plugin: it calls this once it loads (it loads after this plugin); when it is already there, add them now
    const register = (reports: ShippedReports) => registerJobsReports(reports, result.scheduler);
    context.services.set('reports.definitions:jobs', register);
    const loaded = context.services.get<ShippedReports>('reports');
    if (loaded) register(loaded);
    await result.ready;
    return result;
}
