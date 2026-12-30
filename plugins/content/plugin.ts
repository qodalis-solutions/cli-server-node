/**
 * The entry point of the content plugin (`qodalis.entry`, `builder.addPlugin`): articles and news links, feed importer
 * sources and comment moderation, with the Console's Content page, the `content` terminal commands, MCP tools, the admin
 * API (`/api/v1/qd/content`) and the public read API (`/api/qd/content/public`). With a `database` setting it keeps
 * the content in that database of the databases plugin (`QdContent*` tables); without one, in memory. The jobs plugin,
 * when present, runs the scheduled publishing and the importers; the server's notifications and audit log are used when
 * the server has them. In code, `configure(builder)` adds sources and more to the same plugin.
 */
import { addConfigHints, type QdConfigSettingDefinition, type QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { QdDatabases } from '@qodalis/server-plugin-databases';
import type { ContentAuthorAvatarsHook, ContentCommenterHook, ContentImportHook } from './model';
import { createContentSiteSource } from './site-source';
import { QdContentBuilder, type ContentJobScheduler, type ContentSourceInput } from './builder';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: QdPluginEntryInfo = { id: 'content', package: '@qodalis/server-plugin-content', title: 'Content', icon: '📰' };

/** After the databases plugin (`QD_PLUGIN_LOAD_ORDER.CORE`) and the jobs plugin (default order) whose database and scheduler it uses. */
export const order = 60;

/** Its settings (code options of the same keys are their defaults; `configure` and `sources` are read from code only). */
export const settings: QdConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps the content; empty: the default SQL connection; None: in memory (lost on a restart)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'publicBaseUrl', label: 'Public base URL', description: 'https://example.com/blog: an article link in the feeds and the sitemap is this + / + slug', type: 'string', default: '', validation: { max: 500 } },
    { key: 'publicApiBaseUrl', label: 'Public API base URL', description: 'https://api.example.com: the feeds\' rel="self" link is this + the endpoint path; empty: built from the request', type: 'string', default: '', validation: { max: 500 } },
    { key: 'feedTitle', label: 'Feed title', description: 'Title of the RSS and Atom feeds', type: 'string', default: 'Articles', validation: { max: 200 } },
    { key: 'feedDescription', label: 'Feed description', type: 'string', default: '', validation: { max: 500 } },
    { key: 'cacheSeconds', label: 'Cache seconds', description: 'Cache-Control max-age of the public API', type: 'number', default: 60, validation: { min: 0, max: 86400 } },
];

/** Form of the settings: placeholders and units (keys and stored values unchanged). */
addConfigHints(settings, {
    publicBaseUrl: { placeholder: 'https://example.com/blog' },
    publicApiBaseUrl: { placeholder: 'https://api.example.com' },
    cacheSeconds: { unit: 'seconds' },
});
/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: QdConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps the content; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const provider = await context.settings({ title: 'Content', description: 'Articles, news links, feed importers and comments', settings: context.connections ? settings : legacySettings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const builder = new QdContentBuilder();
    // The connection the setting names (empty: the default SQL one; none: no database); a server without connections reads the old name
    const named = text('database');
    const chosen = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const databases = chosen ? context.services.get<QdDatabases>('databases') : undefined;
    if (chosen && !databases) {
        if (named) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before content, or empty the database setting');
        context.logger.warn('content: the databases plugin is not loaded: the content stays in memory');
    }
    const database = databases ? chosen : '';
    if (database && databases) {
        builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    }
    const baseUrl = text('publicBaseUrl');
    if (baseUrl) builder.publicBaseUrl(baseUrl);
    if (text('publicApiBaseUrl')) builder.publicApiBaseUrl(text('publicApiBaseUrl'));
    builder.feed(text('feedTitle') || 'Articles', text('feedDescription'));
    const cache = Number(provider.value('settings', 'cacheSeconds'));
    if (Number.isFinite(cache)) builder.cacheSeconds(cache);
    for (const source of (context.options.sources as ContentSourceInput[] | undefined) ?? []) builder.addSource(source);
    if (context.options.allowPrivateFeedHosts === true) builder.allowPrivateFeedHosts();
    if (context.options.background === false) builder.background(false);
    if (context.options.importOnStart === true) builder.importOnStart();
    if (typeof context.options.onImport === 'function') builder.onImport(context.options.onImport as ContentImportHook);
    if (typeof context.options.commenter === 'function') builder.commenter(context.options.commenter as ContentCommenterHook);
    if (typeof context.options.authorAvatars === 'function') builder.authorAvatars(context.options.authorAvatars as ContentAuthorAvatarsHook);
    builder
        .setAudit((entry) => context.audit(entry))
        .setNotifications(() => context.notifications)
        .setLogger(context.logger)
        .useJobs(context.services.get<ContentJobScheduler>('jobs.scheduler'));
    const configure = context.options.configure as ((builder: QdContentBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    await result.ready;
    context.services.set('content', result.service);
    // The site plugin finds the articles as a data source (`site.sources:content`), whichever loads first
    context.services.set('site.sources:content', createContentSiteSource(result.service));
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('content', () => result.dispose());
    return result;
}
