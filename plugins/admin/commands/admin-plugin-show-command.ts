import { CliCommandProcessor, CliProcessCommand, getPositionals, type CliOutputAction, type CliOutputKeyValueEntry, type QdServerPluginState, type ICliOutput } from '@qodalis/server-abstractions';
import { ModuleInfo, ModuleRegistry } from '../services/module-registry';
import type { PluginDependencyGraph } from '../services/plugin-dependency-graph';
import type { InstalledServerPlugin, ServerPluginMarketplace } from '../services/server-plugin-marketplace';
import { PLUGIN_STATUS_TONES } from './admin-plugin-deps-command';
import { needsConfigurationText } from './admin-server-plugins-command';
import { RESTART_ACTION, RESTART_TITLE, json, jsonParam, sourceText } from './admin-output';

/** The module of the `admin` command: never disabled from the terminal. */
const ADMIN_MODULE = 'admin';

/** Tones of a module's state. */
export const MODULE_TONES = { enabled: 'success', disabled: 'muted' } as const;

/** What `admin plugins show` reads: the same services as `GET /plugins/:id`, `/plugins/installed` and the plugin store. */
export interface AdminPluginShowDeps {
    registry: ModuleRegistry;
    /** What this start loaded through the plugin entries (`builder.serverPlugins.states()`). */
    states: () => readonly QdServerPluginState[];
    dependencyGraph?: () => PluginDependencyGraph;
    serverMarketplace?: ServerPluginMarketplace;
    canRestart: boolean;
}

/** `{ a: '>=1', b: 'before:*' }` -> `a >=1, b before:*`. */
const requiresText = (requires: Record<string, string> | undefined) =>
    requires && Object.keys(requires).length ? Object.entries(requires).map(([k, r]) => `${k} ${r}`).join(', ') : '';

/**
 * `admin plugins show <id>`: one plugin as the Console's plugin page shows it: its command module (enabled or
 * disabled, commands), how it loaded this start (status, source, settings provider, dependencies) and, installed from
 * the plugin store, its install record.
 */
export class AdminPluginsShowProcessor extends CliCommandProcessor {
    command = 'show';
    readOnly = true;
    aliases = ['get'];
    description = 'Shows a plugin: version, source, status, commands, dependencies, its settings provider; actions to configure, enable or disable it';
    acceptsValue = true;
    valueRequired = true;
    parameters = [jsonParam];
    examples = [{ command: 'admin plugins show weather', description: 'The weather plugin' }];

    constructor(private readonly deps: AdminPluginShowDeps) {
        super();
    }

    /**
     * Output v2: a heading (`<id> <version>`), a key-value (the fields it has), callouts for a plugin that needs
     * configuration, other plugins, a restart or failed, and actions Configure, Enable/Disable, Dependencies, Restart,
     * Remove. `--json`: `{ module, plugin, installed }` (null for each it does not have). Exit 1 for an unknown id.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const words = getPositionals(command);
        if (words.length !== 1) {
            out.error('Error: name one plugin: admin plugins show <id>');
            return 1;
        }
        const id = words[0];
        const key = id.toLowerCase();
        const module: ModuleInfo | undefined = this.deps.registry.getById(id);
        const states = this.deps.states();
        const state =
            states.find((s) => s.name.toLowerCase() === key || s.package === id) ?? (module ? states.find((s) => s.name.toLowerCase() === module.id) : undefined);
        const records = this.deps.serverMarketplace?.installedRecords() ?? [];
        const record = records.find((r) => r.name.toLowerCase() === key || r.package === id || (state && r.name === state.name));
        const installed: InstalledServerPlugin | undefined = record ? this.deps.serverMarketplace!.view(record) : undefined;
        if (!module && !state && !installed) {
            out.error(`Error: unknown plugin: ${id} (admin plugins lists the command modules, admin plugins installed the plugins from the plugin store)`);
            return 1;
        }
        if (command.args?.json) {
            out.text(json({ module: module ?? null, plugin: state ?? null, installed: installed ?? null }));
            return 0;
        }

        const name = state?.name ?? installed?.name ?? module!.id;
        const version = installed?.version ?? state?.version ?? module?.version;
        // The status of the plugin: the store record's (it knows pending and removed), else this start's
        const status = installed?.status ?? state?.status;
        const settings = installed?.settings ?? state?.settings;
        const missing = installed?.missing ?? state?.missing;
        const error = installed?.error ?? state?.error;
        const graph = this.deps.dependencyGraph?.();
        const node = graph?.nodes.find((n) => n.id === name && n.status !== 'missing');
        const dependents = installed?.dependents ?? state?.dependents ?? (graph ? [...new Set(graph.edges.filter((e) => e.to === name && e.kind !== 'optional').map((e) => e.from))] : []);
        const requires = requiresText(installed?.requires ?? state?.requires);

        out.heading(`${name}${version ? ` ${version}` : ''}`, { icon: 'plug' });
        const entries: CliOutputKeyValueEntry[] = [];
        if (installed?.title && installed.title !== name) entries.push({ key: 'Title', value: installed.title });
        else if (module && module.name !== name) entries.push({ key: 'Name', value: module.name });
        if (status) entries.push({ key: 'Status', value: status, type: 'status', tones: PLUGIN_STATUS_TONES });
        entries.push({ key: 'Source', value: sourceText(installed ? 'marketplace' : (state?.source ?? node?.source ?? 'code')) });
        if (state?.package ?? installed?.package) entries.push({ key: 'Package', value: (installed?.package ?? state?.package)! });
        if (module) {
            entries.push({ key: 'Module', value: module.enabled ? 'enabled' : 'disabled', type: 'status', tones: MODULE_TONES });
            entries.push({ key: 'Commands', value: module.processors, type: 'tags' });
            if (module.author) entries.push({ key: 'Author', value: module.author });
        }
        const description = installed?.description ?? module?.description;
        if (description) entries.push({ key: 'Description', value: description });
        entries.push({ key: 'Settings', value: settings ? `config get ${settings}` : 'none' });
        if (requires) entries.push({ key: 'Requires', value: requires });
        entries.push({ key: 'Required by', value: dependents.length ? dependents.join(', ') : 'none' });
        if (installed) {
            entries.push({ key: 'Installed', value: installed.installedAt, type: 'datetime' });
            entries.push({ key: 'By', value: installed.installedBy || '-' });
            if (installed.loadedVersion && installed.loadedVersion !== installed.version) entries.push({ key: 'Running', value: installed.loadedVersion });
        }
        if (error) entries.push({ key: 'Error', value: error });
        out.keyValue(entries);

        const actions: CliOutputAction[] = [];
        if (settings) actions.push({ label: 'Configure', command: `config get ${settings}` });
        let needsRestart = false;
        if (status === 'needs-configuration') {
            out.callout('warning', needsConfigurationText(name, settings, missing), { title: 'Needs configuration' });
            needsRestart = true;
        } else if (status === 'needs-dependencies') {
            out.callout('warning', `A plugin it requires is missing, incompatible or did not load: admin plugins deps ${name} shows which.`, { title: 'Needs other plugins' });
        } else if (status === 'failed') {
            out.callout('danger', error ?? 'The last start could not load it.', { title: 'Failed to load' });
        } else if (status === 'pending') {
            out.callout('warning', `Installed or updated: ${version} runs after a restart (admin restart, or the Console).`, { title: RESTART_TITLE });
            needsRestart = true;
        } else if (status === 'removed') {
            out.callout('warning', 'Removed: it runs until the server restarts (admin restart, or the Console).', { title: RESTART_TITLE });
            needsRestart = true;
        }
        if (module && module.id !== ADMIN_MODULE) {
            actions.push(module.enabled ? { label: 'Disable', command: `admin plugins disable ${module.id}`, tone: 'warning' } : { label: 'Enable', command: `admin plugins enable ${module.id}` });
        }
        if (node || requires || dependents.length) actions.push({ label: 'Dependencies', command: `admin plugins deps ${name}` });
        if (needsRestart && this.deps.canRestart) actions.push(RESTART_ACTION);
        if (installed && installed.status !== 'removed') actions.push({ label: 'Remove', command: `admin plugins remove ${installed.name}`, tone: 'error' });
        if (actions.length) out.actions(actions);
        return 0;
    }
}
