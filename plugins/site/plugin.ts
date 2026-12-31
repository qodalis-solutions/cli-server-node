/**
 * The entry point of the site plugin (`qodalis.entry`, `builder.addPlugin`): a site builder. Several sites, pages made of blocks, drafts and publishing, revisions, site
 * versions with rollback, redirects, menus, forms and uploads, with the Console's Site page, the `site` terminal commands, MCP tools, the admin API (`/api/v1/qd/site`),
 * the public routes (`/api/qd/site/public`) and the published sites themselves, served at the server's root by host name or path. With a `database` setting it keeps
 * everything in that database of the databases plugin (`QdSite*` tables); without one, in memory. The media of a site are files of Files (the filesystem plugin, which the site plugin requires).
 */
import { addConfigHints, type QdConfigSettingDefinition, type QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { QdDatabases } from '@qodalis/server-plugin-databases';
import { QdSiteBuilder, type SiteJobScheduler } from './builder';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: QdPluginEntryInfo = { id: 'site', package: '@qodalis/server-plugin-site', title: 'Site', icon: '🌐', requires: { filesystem: '*' } };

/** After the databases plugin (`QD_PLUGIN_LOAD_ORDER.CORE`) and the jobs plugin (default order) whose database and scheduler it uses. */
export const order = 60;

/** Its settings (code options of the same keys are their defaults). */
export const settings: QdConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps the sites; empty: the default SQL connection; None: in memory (lost on a restart)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'maxUploadMb', label: 'Largest upload', description: 'The largest file a site accepts as an upload', type: 'number', default: 10, validation: { min: 1, max: 1024 }, requiresRestart: true },
    { key: 'cacheSeconds', label: 'Cache seconds', description: 'Cache-Control max-age of the served pages', type: 'number', default: 60, validation: { min: 0, max: 86400 } },
    { key: 'submissionsPerHour', label: 'Submissions per hour', description: 'The most form posts per hour from one address to one form', type: 'number', default: 10, validation: { min: 1, max: 10000 } },
    { key: 'submissionsPerFormPerHour', label: 'Submissions per form per hour', description: 'The most form posts per hour to one form from everyone', type: 'number', default: 200, validation: { min: 1, max: 100000 } },
    { key: 'dataMaxRows', label: 'Rows fetched per collection', description: 'The most rows a site fetches of a collection of a data source', type: 'number', default: 1000, validation: { min: 1, max: 5000 } },
    { key: 'dataCacheSeconds', label: 'Data cache seconds', description: 'How long the rows of a collection are kept per process (0: not at all)', type: 'number', default: 30, validation: { min: 0, max: 86400 } },
    { key: 'themeScripts', label: 'Theme scripts', description: 'Whether the scripts of installed themes run on the sites: allow, official (bundled and Plugin store themes only) or deny', type: 'enum', default: 'allow', validation: { options: ['allow', 'official', 'deny'] } },
    { key: 'disabledBlockPacks', label: 'Block packs switched off', description: 'The ids of block packs (blocks that other plugins add to the builder) that are switched off: their blocks are placeholders and their scripts do not run (`site blocks disable <id>`)', type: 'string[]', default: [] },
    { key: 'keepVersions', label: 'Versions kept', description: 'The versions kept per site, newest first (the live one is never deleted)', type: 'number', default: 20, validation: { min: 1, max: 1000 } },
];

addConfigHints(settings, { maxUploadMb: { unit: 'MB' }, cacheSeconds: { unit: 'seconds' }, dataCacheSeconds: { unit: 'seconds' }, submissionsPerHour: { unit: 'per hour' }, submissionsPerFormPerHour: { unit: 'per hour' } });

/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: QdConfigSettingDefinition[] = settings.map((s) =>
    s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps the sites; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s,
);

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const provider = await context.settings({ title: 'Site', description: 'Sites, pages, publishing, forms and uploads', settings: context.connections ? settings : legacySettings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const number = (key: string) => Number(provider.value('settings', key));
    const builder = new QdSiteBuilder();
    const named = text('database');
    const chosen = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const databases = chosen ? context.services.get<QdDatabases>('databases') : undefined;
    if (chosen && !databases) {
        if (named) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before site, or empty the database setting');
        context.logger.warn('site: the databases plugin is not loaded: the sites stay in memory');
    }
    const database = databases ? chosen : '';
    if (database && databases) builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    if (Number.isFinite(number('maxUploadMb'))) builder.maxUploadMb(number('maxUploadMb'));
    if (Number.isFinite(number('cacheSeconds'))) builder.cacheSeconds(number('cacheSeconds'));
    if (Number.isFinite(number('submissionsPerHour'))) builder.submissionsPerHour(number('submissionsPerHour'));
    if (Number.isFinite(number('submissionsPerFormPerHour'))) builder.submissionsPerFormPerHour(number('submissionsPerFormPerHour'));
    if (['allow', 'official', 'deny'].includes(text('themeScripts'))) builder.themeScripts(text('themeScripts') as 'allow' | 'official' | 'deny');
    if (Number.isFinite(number('keepVersions'))) builder.keepVersions(number('keepVersions'));
    if (Number.isFinite(number('dataMaxRows'))) builder.dataMaxRows(number('dataMaxRows'));
    if (Number.isFinite(number('dataCacheSeconds'))) builder.dataCacheSeconds(number('dataCacheSeconds'));
    builder.blockPackSettings({
        disabled: () => {
            const value = provider.value('settings', 'disabledBlockPacks');
            return Array.isArray(value) ? value.map(String) : [];
        },
        save: async (ids) => {
            await provider.update('settings', { disabledBlockPacks: ids }, undefined);
        },
    });
    builder.useServices(context.services);
    if (context.options.render === 'client') builder.render('client');
    if (context.options.background === false) builder.background(false);
    builder
        .setAudit((entry) => context.audit(entry))
        .setNotifications(() => context.notifications)
        .setLogger(context.logger)
        .useJobs(context.services.get<SiteJobScheduler>('jobs.scheduler'));
    const configure = context.options.configure as ((builder: QdSiteBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    await result.ready;
    // The whole service is not shared: it holds the themes, actions and every owner argument of the plugin. Other plugins add blocks through `site.blocks` only
    // (`services.get('site.blocks')?.register(pack)`; optional for them): a plugin the loader initialised gets a facade bound to its own identity.
    context.services.set('site.blocks', result.service.blocks);
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('site', () => result.dispose());
    return result;
}
