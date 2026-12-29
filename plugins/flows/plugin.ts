/**
 * The entry point of the flows plugin (`qodalis.entry`, `builder.addPlugin`): automations of one trigger and steps that
 * run commands, call HTTP APIs, publish events, notify, wait and branch, written in the Console's builder, as YAML, in
 * files or in code, and run durably. With a `database` setting it keeps flows and runs in that database of the databases
 * plugin; without one, in memory. The jobs plugin runs the schedule triggers and the daily prune, `commands.executor`
 * runs commands, `events.catalog` gives published events their audience. Other plugins add step types as the service
 * `flows.steps:<pluginId>` or through the shared `flows` service (`registerStep`).
 */
import { addConfigHints, type CliNormalizedDeclaration, type CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult, CliPluginCommandExecutor, FlowStepType, ICliNotifications } from '@qodalis/cli-server-abstractions';
import { COMMANDS_EXECUTOR_SERVICE } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { isAbsolute, resolve } from 'path';
import { pluginStepsFromServices } from './plugin-steps';
import { flowDirectory, flowFiles, pluginSourcesFromServices, type IFlowDefinitionSource } from './sources';
import { CliFlowsBuilder, type FlowsPluginScheduler } from './builder';
import type { FlowsCaller } from './service';

export const plugin: CliPluginEntryInfo = {
    id: 'flows',
    package: '@qodalis/cli-server-plugin-flows',
    title: 'Flows',
    icon: '🔀',
    optional: { jobs: '*', databases: '*', messaging: '*' },
    provides: ['flows'],
};

/** After the databases, jobs and messaging plugins whose database, scheduler and steps it uses. */
export const order = 60;

export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps flows and runs; empty: the default SQL connection; None: in memory (lost on a restart)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'definitionFiles', label: 'Definition files', description: 'Paths or globs (*, **) of *.flow.yaml files, relative to the server data directory; flows are reloaded when the files change', type: 'string[]', default: [], validation: { max: 100 } },
    { key: 'definitionDirectory', label: 'Definition directory', description: 'A directory whose *.flow.yaml files are flows (relative to the server data directory); empty: none', type: 'string', default: '', validation: { max: 500 } },
    { key: 'definitionMode', label: 'Definition mode', description: 'code: the flows of these files are read-only and follow the file; seed: new flows are imported once as editable flows', type: 'enum', default: 'code', validation: { options: ['code', 'seed'] } },
    { key: 'httpAllowedHosts', label: 'HTTP allowed hosts', description: 'Host names the HTTP step may call (entries may start with *.); empty: any public host', type: 'string[]', default: [], validation: { max: 100 } },
    { key: 'cacheNamespaces', label: 'Cache namespaces flows may clear', description: 'Cache namespaces besides flows.steps that the cache.invalidate step may name; empty: only flows.steps', type: 'string[]', default: [], validation: { max: 100 } },
    { key: 'maxRunSeconds', label: 'Max run seconds', description: 'A run that was active (since it started or was last resumed after a wait or a task) for longer than this ends timed_out', type: 'number', default: 86400, validation: { min: 1, max: 31536000 } },
    { key: 'maxRunDays', label: 'Max run days', description: 'A run older than this, waits included, ends timed_out; a task due time or wait longer than this is an issue when a flow is published', type: 'number', default: 30, validation: { min: 1, max: 365 } },
    { key: 'maxRunSteps', label: 'Max run steps', description: 'The steps one run may enter (each pass of a loop counts); a run over it fails with step_limit', type: 'number', default: 10000, validation: { min: 10, max: 100000 } },
    { key: 'runRetentionDays', label: 'Run retention days', description: 'Finished runs older than this are deleted once a day', type: 'number', default: 30, validation: { min: 1, max: 3650 } },
    { key: 'workerIntervalMs', label: 'Worker interval (ms)', description: 'How often a server instance looks for runs to advance', type: 'number', default: 2000, validation: { min: 200, max: 60000 } },
    { key: 'maxParallelRuns', label: 'Parallel runs', description: 'Runs one server instance advances at a time', type: 'number', default: 10, validation: { min: 1, max: 100 } },
];

/** Form of the settings: groups, units, the definition mode only with a definition source, the cache namespaces as a choice (keys and stored values unchanged). */
addConfigHints(settings, {
    database: { group: 'Storage' },
    definitionFiles: { group: 'Definitions', placeholder: 'flows/*.flow.yaml' },
    definitionDirectory: { group: 'Definitions', placeholder: 'flows' },
    definitionMode: { group: 'Definitions', visibleWhen: { key: 'definitionFiles', anyOf: [{ key: 'definitionFiles', notEmpty: true }, { key: 'definitionDirectory', notEmpty: true }] } },
    httpAllowedHosts: { group: 'Limits', placeholder: '*.example.com' },
    cacheNamespaces: { group: 'Limits', choices: { provider: 'cache-namespaces', allowCustom: true }, placeholder: 'billing.rates' },
    maxRunSeconds: { group: 'Limits', unit: 'seconds' },
    maxRunDays: { group: 'Limits', unit: 'days' },
    maxRunSteps: { group: 'Limits', unit: 'steps' },
    runRetentionDays: { group: 'Limits', unit: 'days' },
    workerIntervalMs: { group: 'Limits', unit: 'ms' },
    maxParallelRuns: { group: 'Limits', unit: 'runs' },
});
/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps flows and runs; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    // A change of a definition setting rebuilds the sources made from the settings (set once the plugin is built)
    let onDefinitionSettings: (() => void) | undefined;
    const apply = () => onDefinitionSettings?.();
    const withApply = (context.connections ? settings : legacySettings).map((s) => (s.key.startsWith('definition') ? { ...s, apply } : s));
    const provider = await context.settings({ title: 'Flows', description: 'Automations: triggers, commands, HTTP calls, events and notifications', settings: withApply });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const number = (key: string, fallback: number) => {
        const n = Number(provider.value('settings', key));
        return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const list = (key: string): string[] => {
        const v = provider.value('settings', key);
        return (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).map((x) => String(x).trim()).filter(Boolean);
    };
    const builder = new CliFlowsBuilder();
    // The connection the setting names (empty: the default SQL one; none: no database); a server without connections reads the old name
    const named = text('database');
    const chosen = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const databases = chosen ? context.services.get<CliDatabases>('databases') : undefined;
    if (chosen && !databases) {
        if (named) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before flows, or empty the database setting');
        context.logger.warn('flows: the databases plugin is not loaded: flows stay in memory');
    }
    const database = databases ? chosen : '';
    if (database && databases) {
        builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    } else {
        builder.useMemory();
    }
    builder
        .setSettings(() => ({
            maxRunSeconds: number('maxRunSeconds', 86_400),
            maxRunDays: number('maxRunDays', 30),
            maxRunSteps: number('maxRunSteps', 10_000),
            runRetentionDays: number('runRetentionDays', 30),
            workerIntervalMs: number('workerIntervalMs', 2000),
            maxParallelRuns: number('maxParallelRuns', 10),
            httpAllowedHosts: list('httpAllowedHosts'),
            cacheNamespaces: list('cacheNamespaces'),
        }))
        .setExecutor(() => context.services.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE))
        .setEventCatalog(() => context.services.get<{ find(type: string): (CliNormalizedDeclaration & { source: string }) | undefined }>('events.catalog'))
        .setNotifications(() => context.notifications as ICliNotifications | undefined)
        .setSecretUse(() => context.services.get<(caller: FlowsCaller, name: string) => boolean>('flows.secretUse'))
        .setSecretService(() => context.services.get<{ get(name: string, flow?: { id: string; name?: string }): string | null | undefined }>('flows.secrets'))
        .setScheduler(context.services.get<FlowsPluginScheduler>('jobs.scheduler'))
        .setAudit((entry) => context.audit(entry))
        .setLogger(context.logger)
        .setPluginSteps(pluginStepsFromServices(context.services));
    // The sources the settings describe: paths are relative to the server's data directory, and a bad file never stops the server (failOnError false)
    builder.setStateDir(context.dataDir).setSettingsSources(() => {
        const files = list('definitionFiles');
        const dir = text('definitionDirectory');
        const mode = text('definitionMode') === 'seed' ? 'seed' : 'code';
        const sources: IFlowDefinitionSource[] = [];
        if (files.length) sources.push(flowFiles(files, { id: 'settings.files', title: 'definition files', mode, failOnError: false, baseDir: context.serverDataDir }));
        if (dir) sources.push(flowDirectory(isAbsolute(dir) ? dir : resolve(context.serverDataDir, dir), { id: 'settings.directory', title: 'definition directory', mode, failOnError: false, baseDir: context.serverDataDir }));
        return { signature: JSON.stringify([files, dir, mode]), sources };
    });
    builder.setPluginDefinitionSources(pluginSourcesFromServices(context.services));
    for (const source of (context.options.definitionSources as IFlowDefinitionSource[] | undefined) ?? []) builder.addDefinitionSource(source);
    for (const flow of (context.options.flows as Array<string | object> | undefined) ?? []) builder.addFlow(flow);
    if (context.options.secrets) builder.setSecrets(context.options.secrets as never);
    for (const step of (context.options.steps as FlowStepType[] | undefined) ?? []) builder.addStep(step);
    if (context.options.background === false) builder.background(false);
    const configure = context.options.configure as ((builder: CliFlowsBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    onDefinitionSettings = () => void result.sources.refreshSettingsSources().catch((err) => context.logger.warn(`flows: definition settings: ${String(err)}`));
    await result.ready;
    if (typeof context.provide === 'function') context.provide('flows', result.service);
    else context.services.set('flows', result.service);
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('flows', () => result.dispose());
    return result;
}
