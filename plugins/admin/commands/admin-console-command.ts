import { CliCommandParameterDescriptor, CliCommandProcessor, CliProcessCommand, col, getPositionals, type CliOutputAction, type ICliCommandProcessor, type ICliOutput } from '@qodalis/server-abstractions';
import { CONSOLE_INSTALL_PERMISSION, ConsoleMarketplace, ConsoleMarketplaceError, type ConsolePluginInfo } from '../services/console-marketplace';
import { CONSOLE_PLUGINS_CONFIG_PROVIDER_ID } from '../services/console-plugin-config';
import { STORE_STATUS_TONES, confirmed, json, jsonParam, storeCall, terminalActor, underProgress, writeActions, yesParam } from './admin-output';

const configParam = new CliCommandParameterDescriptor('config', "The values of the plugin's settings, a JSON object: --config '{\"refreshSeconds\":60}'", false, 'string');

/** `--config`: a JSON object (text, or already parsed by the client); undefined when absent. Throws 400 when it is not one. */
function configArg(command: CliProcessCommand): Record<string, unknown> | undefined {
    const raw = command.args?.config;
    if (raw === undefined || raw === null) return undefined;
    let value: unknown = raw;
    if (typeof raw === 'string') {
        try {
            value = JSON.parse(raw);
        } catch {
            value = undefined;
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ConsoleMarketplaceError(400, 'invalid --config: use a JSON object, e.g. --config \'{"key":"value"}\'');
    }
    return value as Record<string, unknown>;
}

/** A setting's value as printed: strings as they are, anything else as JSON. */
function settingText(value: unknown): string {
    if (value === null || value === undefined) return '(none)';
    return typeof value === 'string' ? value : JSON.stringify(value);
}

/** `required; min 5; max 3600; pattern x; one of a, b`, or empty. */
function ruleText(s: ConsolePluginInfo['settings'][number]): string {
    const v = s.validation ?? {};
    return [
        v.required ? 'required' : '',
        v.min !== undefined ? `min ${v.min}` : '',
        v.max !== undefined ? `max ${v.max}` : '',
        v.pattern !== undefined ? `pattern ${v.pattern}` : '',
        v.options?.length ? `one of ${v.options.join(', ')}` : '',
    ]
        .filter(Boolean)
        .join('; ');
}

/** The settings table: Key (code), Value, Type, Default, Rule, Changed (bool). */
function writeSettings(out: ICliOutput, info: ConsolePluginInfo): void {
    out.table(
        info.settings.map((s) => [s.key, settingText(s.value), s.type, settingText(s.default), ruleText(s), !s.isDefault]),
        [col.code('Key'), col.text('Value'), col.text('Type'), col.text('Default'), col.text('Rule'), col.bool('Changed')],
    );
}

/** The warnings of an install or update (settings ignored), as one callout. */
function writeWarnings(out: ICliOutput, warnings: string[] | undefined): void {
    if (warnings?.length) out.callout('warning', warnings.join('\n'), { title: 'Warning' });
}

/** The status of a plugin in the plugin store (as `admin plugins search`) and its detail. */
function consoleStoreStatus(p: Awaited<ReturnType<ConsoleMarketplace['search']>>['items'][number]): { status: string; detail: string } {
    let status: string;
    let detail: string;
    if (p.installed?.source === 'code') {
        status = 'in code';
        detail = `added in code${p.installed.version ? ` ${p.installed.version}` : ''}${p.updateAvailable ? ', newer version in the plugin store' : ''}`;
    } else if (p.installed) {
        status = p.updateAvailable ? 'update available' : 'installed';
        detail = `installed ${p.installed.version}`;
    } else {
        status = p.allowed ? 'installable' : 'blocked';
        detail = p.allowed ? '' : (p.blockedReason ?? '');
    }
    if (p.requires && !p.requires.installed) detail = `${detail ? `${detail}; ` : ''}needs server plugin ${p.requires.serverPackage}`;
    return { status, detail };
}

class AdminConsoleListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    aliases = ['ls'];
    description = 'Lists the Console plugins installed from the plugin store: page id, package, version, who installed them';
    parameters = [jsonParam];

    constructor(private readonly marketplace: ConsoleMarketplace) {
        super();
    }

    /**
     * Output v2: an info line (count, plugin store, install mode), a table ID, Package, Version, Update (bool),
     * Installed (datetime), By (each row opens `admin console info <name>`); actions Update <name> per update.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const plugins = await this.marketplace.installed({ checkUpdates: true });
            if (command.args?.json) return out.text(json(plugins));
            const { marketplaceUrl, install } = this.marketplace.info();
            if (plugins.length === 0) {
                return out.info(`No Console plugins installed (plugin store ${marketplaceUrl}, install: ${install}; admin console search <query> finds some).`);
            }
            out.info(`${plugins.length} Console plugin(s) from ${marketplaceUrl} (install: ${install})`);
            out.table(
                plugins.map((p) => [p.id, p.name, p.version, !!p.updateAvailable, p.installedAt || null, p.installedBy || '-']),
                [col.text('ID'), col.text('Package'), col.text('Version'), col.bool('Update'), col.datetime('Installed'), col.text('By')],
                { rowCommand: plugins.map((p) => `admin console info ${p.name}`) },
            );
            writeActions(
                out,
                plugins.filter((p) => p.updateAvailable).map((p) => ({ label: `Update ${p.name}`, command: `admin console update ${p.name}` })),
            );
        });
    }
}

class AdminConsoleSearchProcessor extends CliCommandProcessor {
    command = 'search';
    readOnly = true;
    description = "Searches the plugin store's Console plugins: package, version, publisher, whether it can be installed";
    acceptsValue = true;
    parameters = [jsonParam];
    examples = [{ command: 'admin console search tickets', description: 'Console plugins about tickets' }];

    constructor(private readonly marketplace: ConsoleMarketplace) {
        super();
    }

    /**
     * Output v2: a table Package, Version, Publisher, Verified (bool), Status (status), Detail (each row opens
     * `admin console info <name> --store`); `<n> of <total> shown` when the store has more.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const query = getPositionals(command).join(' ');
            const result = await this.marketplace.search({ query, pageSize: 50 });
            if (command.args?.json) return out.text(json(result));
            if (result.items.length === 0) return out.info(query ? `No Console plugins match "${query}".` : 'The plugin store lists no Console plugins.');
            out.table(
                result.items.map((p) => {
                    const { status, detail } = consoleStoreStatus(p);
                    return [p.name, p.version ?? p.latest ?? null, p.publisher?.name ?? null, !!p.publisher?.verified, status, detail];
                }),
                [col.text('Package'), col.text('Version'), col.text('Publisher'), col.bool('Verified'), col.status('Status', STORE_STATUS_TONES), col.text('Detail')],
                { rowCommand: result.items.map((p) => `admin console info ${p.name} --store`) },
            );
            if (result.total > result.items.length) out.info(`${result.items.length} of ${result.total} shown`);
        });
    }
}

class AdminConsoleInstallProcessor extends CliCommandProcessor {
    command = 'install';
    readOnly = false;
    description = 'Installs a Console plugin from the plugin store (the newest version this Console runs, or name@version)';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [CONSOLE_INSTALL_PERMISSION];
    examples = [
        { command: 'admin console install @qodalis/console-module-jobs', description: 'The newest version' },
        { command: 'admin console install @acme/console-plugin-tickets@1.2.0', description: 'A given version' },
        { command: `admin console install @acme/console-plugin-tickets --config '{"refreshSeconds":60}'`, description: 'With values for its settings' },
    ];
    parameters = [configParam, jsonParam];

    constructor(private readonly marketplace: ConsoleMarketplace) {
        super();
    }

    /**
     * Output v2: a progress `Installing <spec> ...` done with `Installed <name>@<version>: the Console page "<title>"
     * (/x/<id>).` (failed with the refusal); the warnings as a callout; actions Settings, Open.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const words = getPositionals(command);
            if (words.length !== 1) {
                out.error('Error: name one package: admin console install <name>[@version]');
                return 1;
            }
            const spec = words[0];
            const at = spec.lastIndexOf('@');
            const [name, version] = at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, undefined];
            const config = configArg(command);
            const plugin = await underProgress(
                out,
                `Installing ${spec} ...`,
                () => this.marketplace.installPlugin(name, version, terminalActor(), config),
                (p) => `Installed ${p.name}@${p.version}: the Console page "${p.title}" (/x/${p.id}).`,
                { quiet: !!command.args?.json },
            );
            if (typeof plugin === 'number') return plugin;
            if (command.args?.json) return out.text(json(plugin));
            writeWarnings(out, plugin.warnings);
            const actions: CliOutputAction[] = [];
            if (plugin.hasConfig) actions.push({ label: 'Settings', command: `admin console config ${plugin.name}` });
            actions.push({ label: 'Info', command: `admin console info ${plugin.name}` });
            writeActions(out, actions);
        });
    }
}

class AdminConsoleUpdateProcessor extends CliCommandProcessor {
    command = 'update';
    readOnly = false;
    description = 'Updates an installed Console plugin to the newest version this Console runs (settings the new version still accepts are kept)';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [CONSOLE_INSTALL_PERMISSION];
    parameters = [configParam, jsonParam];

    constructor(private readonly marketplace: ConsoleMarketplace) {
        super();
    }

    /**
     * Output v2: a progress `Updating <name> ...` done with `Updated <name> from <a> to <b>.` or `<name> is already at
     * <v>, the newest version.[ Its settings were changed.]`; the settings dropped and the warnings as callouts; action
     * Settings.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const words = getPositionals(command);
            if (words.length !== 1) {
                out.error('Error: name one package: admin console update <name>');
                return 1;
            }
            const config = configArg(command);
            const applied = config && Object.keys(config).length > 0 ? ' Its settings were changed.' : '';
            const result = await underProgress(
                out,
                `Updating ${words[0]} ...`,
                () => this.marketplace.updatePlugin(words[0], undefined, terminalActor(), config),
                (r) =>
                    r.changed
                        ? `Updated ${r.plugin.name} from ${r.previousVersion} to ${r.plugin.version}.`
                        : `${r.plugin.name} is already at ${r.plugin.version}, the newest version.${applied}`,
                { quiet: !!command.args?.json },
            );
            if (typeof result === 'number') return result;
            if (command.args?.json) return out.text(json({ ...result.plugin, configDropped: result.configDropped, ...(result.warnings ? { warnings: result.warnings } : {}) }));
            if (!result.changed) return;
            if (result.configDropped.length) out.callout('warning', `Settings dropped (the new version no longer accepts them): ${result.configDropped.join(', ')}`);
            writeWarnings(out, result.warnings);
            if (result.plugin.hasConfig) out.actions([{ label: 'Settings', command: `admin console config ${result.plugin.name}` }]);
        });
    }
}

class AdminConsoleRemoveProcessor extends CliCommandProcessor {
    command = 'remove';
    destructive = true;
    aliases = ['uninstall'];
    description = 'Removes an installed Console plugin after a confirm (--yes skips it): its page, its files and its settings';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [CONSOLE_INSTALL_PERMISSION];
    parameters = [yesParam('Remove'), jsonParam];
    examples = [
        { command: 'admin console remove @acme/console-plugin-tickets', description: 'Asks, then removes it' },
        { command: 'admin console remove @acme/console-plugin-tickets --yes', description: 'Without asking' },
    ];

    constructor(private readonly marketplace: ConsoleMarketplace) {
        super();
    }

    /**
     * Output v2: the confirm `Remove the Console plugin <name>@<version> (the page <id>) and its settings?` (flag `yes`,
     * also `-y`; no default) when it is installed, then a success line `Removed <name>@<version> (the page <id>).`
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const words = getPositionals(command);
            if (words.length !== 1) {
                out.error('Error: name one package: admin console remove <name>');
                return 1;
            }
            // Asked only when it is installed: otherwise the removal says why it cannot
            const record = this.marketplace.recordOf(words[0]);
            if (record && !(await confirmed(out, command, `Remove the Console plugin ${record.name}@${record.version} (the page ${record.id}) and its settings?`))) {
                out.info('Not removed.');
                return 0;
            }
            const plugin = await this.marketplace.removePlugin(words[0], terminalActor());
            if (command.args?.json) return out.text(json(plugin));
            out.success(`Removed ${plugin.name}@${plugin.version} (the page ${plugin.id}).`);
        });
    }
}

class AdminConsoleInfoProcessor extends CliCommandProcessor {
    command = 'info';
    readOnly = true;
    description = "Shows an installed Console plugin: version, page, files, and its settings with their values; --store: the plugin store's entry and versions";
    acceptsValue = true;
    valueRequired = true;
    parameters = [new CliCommandParameterDescriptor('store', "The plugin store's entry (versions, publisher), installed or not", false, 'boolean'), jsonParam];
    examples = [
        { command: 'admin console info @acme/console-plugin-tickets', description: 'The plugin and its settings' },
        { command: 'admin console info @acme/console-plugin-tickets --store', description: 'Its versions in the plugin store' },
    ];

    constructor(private readonly marketplace: ConsoleMarketplace) {
        super();
    }

    /**
     * Output v2: a heading `<name>@<version>`, a key-value Page, Installed (datetime), By, Files; the settings
     * (heading, table, info how to change one) or `Settings: none`; actions Settings, Update, Remove.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const words = getPositionals(command);
            if (words.length !== 1) {
                out.error('Error: name one package: admin console info <name>');
                return 1;
            }
            if (command.args?.store === true || command.args?.store === 'true') return this.store(words[0], !!command.args?.json, out);
            const info = await this.marketplace.pluginInfo(words[0]);
            if (command.args?.json) return out.text(json(info));
            const p = info.plugin;
            out.heading(`${p.name}@${p.version}`, { icon: 'plug' });
            out.keyValue([
                { key: 'Page', value: `${p.title} (/x/${p.id})` },
                { key: 'Installed', value: p.installedAt, type: 'datetime' },
                { key: 'By', value: p.installedBy || '-' },
                { key: 'Files', value: info.files.map((f) => `${f.file} (${f.size} bytes)`), type: 'tags' },
                ...(info.settings.length ? [] : [{ key: 'Settings', value: 'none' }]),
            ]);
            if (info.settings.length) {
                out.heading(`Settings (version ${info.configVersion})`, { level: 2 });
                writeSettings(out, info);
                out.info(`Change one: config set ${CONSOLE_PLUGINS_CONFIG_PROVIDER_ID}.${p.id}.<key> <value>`);
            }
            out.actions([
                ...(info.settings.length ? [{ label: 'Settings', command: `admin console config ${p.name}` }] : []),
                { label: 'Update', command: `admin console update ${p.name}` },
                { label: 'Remove', command: `admin console remove ${p.name}`, tone: 'error' as const },
            ]);
        });
    }

    /**
     * `--store`: a heading (the title), a key-value Package, Latest, Installed, Status (status), Publisher, Verified;
     * a table of the versions Version, Published (datetime), Allowed (bool), Reason; action Install when it can be.
     */
    private async store(name: string, asJson: boolean, out: ICliOutput): Promise<void> {
        const p = await this.marketplace.details(name);
        if (asJson) return out.text(json(p));
        const { status, detail } = consoleStoreStatus(p);
        const latest = (p as { latest?: unknown }).latest;
        out.heading(p.title ?? p.name, { icon: 'plug' });
        out.keyValue([
            { key: 'Package', value: p.name },
            { key: 'Latest', value: typeof latest === 'string' ? latest : '-' },
            { key: 'Installed', value: p.installed ? `${p.installed.version ?? 'unknown version'}${p.installed.source === 'code' ? ' (added in code)' : ''}` : 'no' },
            { key: 'Status', value: status, type: 'status', tones: STORE_STATUS_TONES },
            ...(detail ? [{ key: 'Detail', value: detail }] : []),
            { key: 'Publisher', value: p.publisher?.name ?? '-' },
            { key: 'Verified', value: !!p.publisher?.verified, type: 'bool' },
        ]);
        const versions = (p.versions ?? []) as Array<{ version: string; publishedAt?: unknown; allowed?: boolean; blockedReason?: string }>;
        if (versions.length) {
            out.heading('Versions', { level: 2 });
            out.table(
                versions.map((v) => [v.version, typeof v.publishedAt === 'string' ? v.publishedAt : null, v.allowed !== false, v.blockedReason ?? '']),
                [col.text('Version'), col.datetime('Published'), col.bool('Allowed'), col.text('Reason')],
            );
        }
        if (!p.installed && p.allowed) out.actions([{ label: 'Install', command: `admin console install ${p.name}` }]);
    }
}

class AdminConsoleConfigProcessor extends CliCommandProcessor {
    command = 'config';
    readOnly = true;
    aliases = ['settings'];
    description = "Shows an installed Console plugin's settings and their values (they live in the config provider console-plugins: change them with config set)";
    acceptsValue = true;
    valueRequired = true;
    parameters = [jsonParam];
    examples = [{ command: 'admin console config @acme/console-plugin-tickets', description: 'Its settings' }];

    constructor(private readonly marketplace: ConsoleMarketplace) {
        super();
    }

    /**
     * Output v2: a heading `<name> settings`, the settings table, a callout info saying where they live and how to
     * change one; actions Show in config, Change. `--json`: `{ values, version }` as `GET .../installed/<name>/config`.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const words = getPositionals(command);
            if (words.length !== 1) {
                out.error('Error: name one package: admin console config <name>');
                return 1;
            }
            if (command.args?.json) return out.text(json(await this.marketplace.pluginConfig(words[0])));
            const info = await this.marketplace.pluginInfo(words[0]);
            const p = info.plugin;
            if (info.settings.length === 0) return out.info(`${p.name} has no settings.`);
            const section = `${CONSOLE_PLUGINS_CONFIG_PROVIDER_ID}.${p.id}`;
            out.heading(`${p.name} settings`, { icon: 'key' });
            writeSettings(out, info);
            out.callout('info', `They live in the config provider ${CONSOLE_PLUGINS_CONFIG_PROVIDER_ID}, section ${p.id} (version ${info.configVersion}): config set ${section}.<key> <value> changes one, config reset ${section}.<key> restores its default.`, {
                title: 'Changing them',
            });
            out.actions([
                { label: 'Show in config', command: `config get ${section}` },
                { label: 'Change', command: `config set ${section}.${info.settings[0].key} <value>` },
            ]);
        });
    }
}

/** `admin console [list|search|info|config|install|update|remove]`. */
export class AdminConsoleProcessor extends CliCommandProcessor {
    command = 'console';
    readOnly = true;
    description = 'Console plugins from the plugin store: list the installed ones, search, info, config, install, update, remove';
    processors: ICliCommandProcessor[];
    parameters = [jsonParam];
    private readonly list: AdminConsoleListProcessor;

    constructor(marketplace: ConsoleMarketplace) {
        super();
        this.list = new AdminConsoleListProcessor(marketplace);
        this.processors = [
            this.list,
            new AdminConsoleSearchProcessor(marketplace),
            new AdminConsoleInfoProcessor(marketplace),
            new AdminConsoleConfigProcessor(marketplace),
            new AdminConsoleInstallProcessor(marketplace),
            new AdminConsoleUpdateProcessor(marketplace),
            new AdminConsoleRemoveProcessor(marketplace),
        ];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
