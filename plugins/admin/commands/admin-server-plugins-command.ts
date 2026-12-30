import { CliCommandParameterDescriptor, CliCommandProcessor, CliProcessCommand, col, getPositionals, type CliOutputAction, type ICliOutput } from '@qodalis/server-abstractions';
import { PLUGIN_STATUS_TONES } from './admin-plugin-deps-command';
import { ConsoleMarketplaceError } from '../services/console-marketplace';
import {
    PLUGINS_INSTALL_PERMISSION,
    SERVER_PLUGIN_PLATFORM,
    SERVER_PLUGIN_PLATFORM_FILTERS,
    ServerPluginAnnotations,
    ServerPluginChangeResult,
    ServerPluginMarketplace,
    ServerPluginPlan,
    MarketplaceServerItem,
    MarketplaceServerVersion,
} from '../services/server-plugin-marketplace';
import {
    RESTART_ACTION,
    RESTART_TEXT,
    RESTART_TITLE,
    STORE_STATUS_TONES,
    confirmed,
    flag,
    json,
    jsonParam,
    storeCall,
    terminalActor,
    underProgress,
    writeActions,
    yesParam,
} from './admin-output';

const forceParam = (what: string) => new CliCommandParameterDescriptor('force', `${what} even when installed plugins require it`, false, 'boolean');
const dryRunParam = new CliCommandParameterDescriptor('dry-run', 'Show the plan (what else is installed, updated or affected) and change nothing', false, 'boolean');

/** `jobs@1.2.0` -> name and version (a scoped package keeps its leading `@`). */
function spec(text: string): [string, string | undefined] {
    const at = text.lastIndexOf('@');
    return at > 0 ? [text.slice(0, at), text.slice(at + 1)] : [text, undefined];
}

/** The hint under a refused install: `--no-deps` installs it alone. */
const conflictHint = (err: ConsoleMarketplaceError) =>
    err.details?.code === 'dependency-conflict' ? 'Install it alone with --no-deps (it then waits for its dependencies).' : undefined;

/** After a change: the restart callout and action, or the line saying none is needed. */
function writeRestart(out: ICliOutput, r: Pick<ServerPluginChangeResult, 'restartRequired'>, actions: CliOutputAction[], canRestart: boolean): void {
    if (r.restartRequired) {
        out.callout('warning', RESTART_TEXT, { title: RESTART_TITLE });
        if (canRestart) actions.push(RESTART_ACTION);
    } else {
        out.info('No restart needed: the server already runs this.');
    }
}

/** A plugin's status in the plugin store (`installed`, `update available`, `installable`, `blocked`, `in code`) and its detail. */
export function serverStoreStatus(p: MarketplaceServerItem & ServerPluginAnnotations): { status: string; detail: string } {
    if (p.installed?.source === 'code') {
        return { status: 'in code', detail: `added in code${p.installed.version ? ` ${p.installed.version}` : ''}${p.updateAvailable ? ', newer version in the plugin store' : ''}` };
    }
    if (p.platform?.installed) return { status: p.updateAvailable ? 'update available' : 'installed', detail: `installed ${p.platform.installed}` };
    if (p.allowed) return { status: 'installable', detail: '' };
    return { status: 'blocked', detail: `${p.blockedReason ?? ''}${p.autoInstallReason ? ` (${p.autoInstallReason})` : ''}` };
}

/** `node` first when the plugin has a Node package, then the others. */
const platformsOf = (p: MarketplaceServerItem & ServerPluginAnnotations) => [...(p.platform ? [SERVER_PLUGIN_PLATFORM] : []), ...p.otherPlatforms.filter((x) => x !== SERVER_PLUGIN_PLATFORM)];

class SearchProcessor extends CliCommandProcessor {
    command = 'search';
    readOnly = true;
    description = "Searches the plugin store's server plugins: this server's package, version, platforms, whether it can be installed";
    acceptsValue = true;
    parameters = [
        new CliCommandParameterDescriptor('platform', `Whose plugins: ${SERVER_PLUGIN_PLATFORM_FILTERS.join(', ')} (default this: the ones for this server)`, false, 'string'),
        jsonParam,
    ];
    examples = [
        { command: 'admin plugins search jobs', description: 'Server plugins about jobs' },
        { command: 'admin plugins search --platform=all', description: 'Every server plugin, also the ones for other platforms' },
    ];

    constructor(private readonly marketplace: ServerPluginMarketplace) {
        super();
    }

    /**
     * Output v2: a table Plugin, Package, Version, Platforms (tags), Publisher, Verified (bool), Status (status),
     * Detail; each row opens `admin plugins info <name>`; `<n> of <total> shown` when the store has more.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const query = getPositionals(command).join(' ');
            const platform = command.args?.platform === undefined ? undefined : String(command.args.platform);
            const result = await this.marketplace.search({ query, pageSize: 50, platform });
            if (command.args?.json) return out.text(json(result));
            if (result.items.length === 0) return out.info(query ? `No server plugins match "${query}".` : 'The plugin store lists no server plugins.');
            out.table(
                result.items.map((p) => {
                    const { status, detail } = serverStoreStatus(p);
                    return [p.name, p.platform?.package ?? `(not for ${SERVER_PLUGIN_PLATFORM})`, p.platform?.latest ?? null, platformsOf(p), p.publisher?.name ?? null, !!p.publisher?.verified, status, detail];
                }),
                [
                    col.text('Plugin'),
                    col.text('Package'),
                    col.text('Version'),
                    col.tags('Platforms'),
                    col.text('Publisher'),
                    col.bool('Verified'),
                    col.status('Status', STORE_STATUS_TONES),
                    col.text('Detail'),
                ],
                { rowCommand: (_row, i) => `admin plugins info ${result.items[i].name}` },
            );
            if (result.total > result.items.length) out.info(`${result.items.length} of ${result.total} shown`);
        });
    }
}

class InfoProcessor extends CliCommandProcessor {
    command = 'info';
    readOnly = true;
    description = "Shows a server plugin of the plugin store: this server's package, the versions, what each needs, whether it is installed";
    acceptsValue = true;
    valueRequired = true;
    parameters = [jsonParam];
    examples = [{ command: 'admin plugins info weather', description: 'The weather plugin in the plugin store' }];

    constructor(private readonly marketplace: ServerPluginMarketplace) {
        super();
    }

    /**
     * Output v2: a heading (the title), a key-value Plugin, Package, Latest, Installed, Status (status), Publisher,
     * Verified (bool), Platforms (tags), Description; a table of this server's versions Version, Published
     * (datetime), Server (the range it needs), Requires, Allowed (bool), Reason; actions Install / Update / Remove /
     * Show by its state.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const words = getPositionals(command);
            if (words.length !== 1) {
                out.error('Error: name one plugin: admin plugins info <name>');
                return 1;
            }
            const p = await this.marketplace.details(words[0]);
            if (command.args?.json) return out.text(json(p));
            const { status, detail } = serverStoreStatus(p);
            out.heading(`${p.title ?? p.name}`, { icon: 'plug' });
            out.keyValue([
                { key: 'Plugin', value: p.name },
                { key: 'Package', value: p.platform?.package ?? `(not for ${SERVER_PLUGIN_PLATFORM})` },
                { key: 'Latest', value: p.platform?.latest ?? '-' },
                { key: 'Installed', value: p.installed ? `${p.installed.version ?? 'unknown version'}${p.installed.source === 'code' ? ' (added in code)' : ''}` : 'no' },
                { key: 'Status', value: status, type: 'status', tones: STORE_STATUS_TONES },
                ...(detail ? [{ key: 'Detail', value: detail }] : []),
                { key: 'Publisher', value: p.publisher?.name ?? '-' },
                { key: 'Verified', value: !!p.publisher?.verified, type: 'bool' as const },
                { key: 'Platforms', value: platformsOf(p), type: 'tags' as const },
                ...(p.description ? [{ key: 'Description', value: p.description }] : []),
            ]);
            const versions = (Array.isArray(p.versions) ? p.versions : []).filter((v) => (v.platform ?? SERVER_PLUGIN_PLATFORM) === SERVER_PLUGIN_PLATFORM) as Array<
                MarketplaceServerVersion & { allowed?: boolean; blockedReason?: string }
            >;
            if (versions.length) {
                out.heading('Versions', { level: 2 });
                out.table(
                    versions.map((v) => [
                        v.version,
                        typeof v.publishedAt === 'string' ? v.publishedAt : null,
                        v.serverRange ?? null,
                        v.requires && Object.keys(v.requires).length ? Object.entries(v.requires).map(([k, r]) => `${k} ${r}`).join(', ') : '',
                        v.allowed !== false,
                        v.blockedReason ?? '',
                    ]),
                    [col.text('Version'), col.datetime('Published'), col.code('Server'), col.text('Requires'), col.bool('Allowed'), col.text('Reason')],
                );
            }
            const actions: CliOutputAction[] = [];
            if (!p.installed && p.allowed) actions.push({ label: 'Install', command: `admin plugins install ${p.name}` });
            if (p.installed?.source === 'marketplace') {
                if (p.updateAvailable) actions.push({ label: 'Update', command: `admin plugins update ${p.name}` });
                actions.push({ label: 'Show', command: `admin plugins show ${p.name}` }, { label: 'Remove', command: `admin plugins remove ${p.name}`, tone: 'error' });
            }
            writeActions(out, actions);
        });
    }
}

class InstalledProcessor extends CliCommandProcessor {
    command = 'installed';
    readOnly = true;
    description = 'Lists the server plugins installed from the plugin store: package, version, status (loaded, pending restart, failed)';
    parameters = [jsonParam];

    constructor(
        private readonly marketplace: ServerPluginMarketplace,
        private readonly canRestart: boolean,
    ) {
        super();
    }

    /**
     * Output v2: an info line (count, plugin store, install mode), a table Plugin, Package, Version, Update (bool:
     * update available), Status (status), Error, Installed (datetime), By (each row opens `admin plugins show
     * <name>`); a callout per plugin needing settings, one for the changes waiting for a restart; actions Update
     * <name> for each update, Restart.
     */
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return storeCall(out, async () => {
            const plugins = await this.marketplace.installed({ checkUpdates: true });
            if (command.args?.json) return out.text(json(plugins));
            const { marketplaceUrl, install } = this.marketplace.info();
            if (plugins.length === 0) {
                return out.info(`No server plugins installed from the plugin store (${marketplaceUrl}, install: ${install}; admin plugins search <query> finds some).`);
            }
            out.info(`${plugins.length} server plugin(s) from ${marketplaceUrl} (install: ${install})`);
            out.table(
                plugins.map((p) => [p.name, p.package, p.version, !!p.updateAvailable, p.status, p.error ?? '', p.installedAt || null, p.installedBy || '-']),
                [
                    col.text('Plugin'),
                    col.text('Package'),
                    col.text('Version'),
                    col.bool('Update'),
                    col.status('Status', PLUGIN_STATUS_TONES),
                    col.text('Error'),
                    col.datetime('Installed'),
                    col.text('By'),
                ],
                { rowCommand: plugins.map((p) => `admin plugins show ${p.name}`) },
            );
            const actions: CliOutputAction[] = plugins.filter((p) => p.updateAvailable).map((p) => ({ label: `Update ${p.name}`, command: `admin plugins update ${p.name}` }));
            for (const p of plugins.filter((x) => x.status === 'needs-configuration')) {
                out.callout('warning', needsConfigurationText(p.name, p.settings, p.missing), { title: `${p.name} needs configuration` });
                if (p.settings) actions.push({ label: `Configure ${p.name}`, command: `config get ${p.settings}` });
            }
            const waiting = plugins.filter((p) => p.status === 'pending' || p.status === 'removed');
            if (waiting.length) {
                out.callout('warning', `${waiting.map((p) => p.name).join(', ')}: ${RESTART_TEXT}`, { title: RESTART_TITLE });
                if (this.canRestart) actions.push(RESTART_ACTION);
            }
            writeActions(out, actions);
        });
    }
}

/** What a plugin in `needs-configuration` needs: the settings, how to save them, the restart. */
export function needsConfigurationText(name: string, settings: string | undefined, missing: readonly string[] | undefined): string {
    const list = missing?.length ? missing.join(', ') : 'its required settings';
    const how = settings ? `config set ${settings}.<section>.<key> <value>` : 'config set';
    return `${name} loaded without its commands: ${list} need a value. Save them (${how}), then restart the server.`;
}

/** The rows of the plan table (Plugin, Action, Version, From, Detail): the plugin first, then what comes with it. */
export function planRows(plan: ServerPluginPlan, from?: string): unknown[][] {
    const rows: unknown[][] = [[plan.plugin.name, plan.action, plan.plugin.version, from ?? '', '']];
    for (const i of plan.install) rows.push([i.name, 'install', i.version, '', `required by ${i.requiredBy.join(', ')} (${i.range})`]);
    for (const u of plan.update) rows.push([u.name, 'update', u.version, u.from ?? '', `required by ${u.requiredBy.join(', ')} (${u.range})`]);
    for (const s of plan.satisfied) rows.push([s.name, 'keep', s.version, '', `${s.range}, ${s.source === 'marketplace' ? 'plugin store' : s.source}`]);
    for (const c of plan.capabilities) rows.push([c.capability, 'capability', null, '', c.providedBy.length ? `provided by ${c.providedBy.join(', ')}` : 'nobody provides it']);
    for (const o of plan.optional) rows.push([o.name, 'optional', o.version ?? null, '', o.installed ? `used (${o.range})` : `not installed (${o.range})`]);
    for (const d of plan.dependents) rows.push([d.name, 'requires it', d.version ?? null, '', d.range]);
    for (const c of plan.conflicts) rows.push([c.id, 'conflict', c.found ?? null, '', c.message]);
    return rows;
}

/** The plan as a table Plugin, Action (status), Version, From, Detail: the plugin first, then what comes with it. */
function writePlan(out: ICliOutput, plan: ServerPluginPlan, from?: string): void {
    const rows = planRows(plan, from);
    out.table(rows, [col.text('Plugin'), col.status('Action', PLAN_ACTION_TONES), col.text('Version'), col.text('From'), col.text('Detail')]);
}

/** Tones of the plan's actions. */
export const PLAN_ACTION_TONES = {
    install: 'info',
    update: 'info',
    remove: 'warning',
    keep: 'success',
    capability: 'muted',
    optional: 'muted',
    'requires it': 'warning',
    conflict: 'error',
} as const;

/** Whether the plan does more than the change asked for (other plugins installed, updated, kept, affected). */
const planInvolvesOthers = (plan: ServerPluginPlan) =>
    plan.install.length + plan.update.length + plan.satisfied.length + plan.capabilities.length + plan.optional.length + plan.dependents.length + plan.conflicts.length > 0;

/**
 * The plan before a change: undefined when the plan cannot be read (the change itself then says why). With
 * `--dry-run`: the plan table, a callout, the exit code (1 when it cannot be done as is).
 */
async function preview(
    out: ICliOutput,
    command: CliProcessCommand,
    marketplace: ServerPluginMarketplace,
    action: 'install' | 'update' | 'remove',
    name: string,
    version: string | undefined,
): Promise<{ plan?: ServerPluginPlan; exit?: number }> {
    const dryRun = flag(command.args?.['dry-run']);
    if (dryRun) {
        return {
            exit: await storeCall(out, async () => {
                const plan = await marketplace.plan(action, name, version);
                if (command.args?.json) {
                    out.text(json(plan));
                    return plan.ok ? 0 : 1;
                }
                writePlan(out, plan, fromVersion(marketplace, plan));
                if (plan.ok) out.callout('info', 'Nothing was changed (--dry-run).', { title: 'The plan can be carried out' });
                else out.callout('danger', planProblems(plan), { title: 'The plan cannot be carried out as is' });
                return plan.ok ? 0 : 1;
            }),
        };
    }
    try {
        return { plan: await marketplace.plan(action, name, version) };
    } catch (err) {
        if (err instanceof ConsoleMarketplaceError) return {};
        throw err;
    }
}

/** The installed version of the plan's plugin (update; the From column). */
function fromVersion(marketplace: ServerPluginMarketplace, plan: ServerPluginPlan): string | undefined {
    if (plan.action !== 'update') return undefined;
    return marketplace.installedRecords().find((r) => r.name === plan.plugin.name)?.version;
}

/** One line per conflict, or the dependents of a removal. */
export function planProblems(plan: ServerPluginPlan): string {
    if (plan.conflicts.length) return plan.conflicts.map((c) => c.message).join('\n');
    if (plan.dependents.length) return `Installed plugins require it: ${plan.dependents.map((d) => `${d.name} (${d.range})`).join(', ')}; --force removes it anyway.`;
    return 'The plugin store refuses it.';
}

class InstallProcessor extends CliCommandProcessor {
    command = 'install';
    description =
        "Installs a server plugin from the plugin store (this server's package, the newest compatible version or name@version) with the plugins it requires; runs after a restart";
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [PLUGINS_INSTALL_PERMISSION];
    parameters = [
        new CliCommandParameterDescriptor('no-deps', 'Install the plugin alone, not the plugins it requires (it waits for them)', false, 'boolean'),
        dryRunParam,
        yesParam('Install'),
        jsonParam,
    ];
    examples = [
        { command: 'admin plugins install weather', description: 'The newest compatible version' },
        { command: 'admin plugins install jobs@1.0.0-beta.31', description: 'A given version' },
        { command: 'admin plugins install store --dry-run', description: 'What would be installed with it' },
        { command: 'admin plugins install store --no-deps', description: 'Without the plugins it requires' },
    ];

    constructor(
        private readonly marketplace: ServerPluginMarketplace,
        private readonly canRestart: boolean,
    ) {
        super();
    }

    /**
     * Output v2: the plan table when other plugins come with it; the confirm `Install <name> <version>[ with <n>
     * other plugin(s)]?` (default yes: a request that cannot answer installs); a progress done with `Installed ...`
     * (failed with the refusal); info lines for what came with it; the restart callout and action.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const words = getPositionals(command);
        if (words.length !== 1) {
            out.error('Error: name one plugin: admin plugins install <name>[@version]');
            return 1;
        }
        const [name, version] = spec(words[0]);
        const noDeps = flag(command.args?.['no-deps']) || command.args?.deps === false || command.args?.deps === 'false';
        let plan: ServerPluginPlan | undefined;
        if (!noDeps) {
            const p = await preview(out, command, this.marketplace, 'install', name, version);
            if (p.exit !== undefined) return p.exit;
            plan = p.plan;
        } else if (flag(command.args?.['dry-run'])) {
            out.info('Installed alone (--no-deps): nothing else is installed with it. Nothing was changed (--dry-run).');
            return 0;
        }
        const asJson = !!command.args?.json;
        if (plan?.ok) {
            if (!asJson && planInvolvesOthers(plan)) writePlan(out, plan);
            const others = plan.install.length;
            const question = `Install ${plan.plugin.name}${plan.plugin.version ? ` ${plan.plugin.version}` : ''}${others ? ` with ${others} other plugin(s)` : ''}?`;
            if (!(await confirmed(out, command, question, { defaultYes: true }))) {
                out.info('Not installed.');
                return 0;
            }
        }
        const r = await underProgress(
            out,
            `Installing ${words[0]} ...`,
            () => this.marketplace.installPlugin(name, version, terminalActor(), { dependencies: !noDeps }),
            (x) => `Installed ${x.name}: ${x.package}@${x.version}.`,
            { hint: conflictHint, quiet: asJson },
        );
        if (typeof r === 'number') return r;
        if (asJson) {
            out.text(json(r));
            return 0;
        }
        const withIt = (r.installed ?? []).filter((i) => i.name !== r.name);
        if (withIt.length) out.info(`With the plugins it requires: ${withIt.map((i) => `${i.name} ${i.version}`).join(', ')}.`);
        if (noDeps && r.requires) out.info(`Not installed with it (--no-deps): ${Object.keys(r.requires).join(', ')}.`);
        const actions: CliOutputAction[] = [];
        writeRestart(out, r, actions, this.canRestart);
        writeActions(out, actions);
        return 0;
    }
}

class UpdateProcessor extends CliCommandProcessor {
    command = 'update';
    description =
        'Updates an installed server plugin to the newest compatible version (or name@version) with what it requires; refused when installed plugins need the current version, unless --force; runs after a restart';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [PLUGINS_INSTALL_PERMISSION];
    parameters = [forceParam('Update it'), dryRunParam, yesParam('Update'), jsonParam];
    examples = [
        { command: 'admin plugins update weather', description: 'To the newest compatible version' },
        { command: 'admin plugins update store --dry-run', description: 'What would be updated with it' },
    ];

    constructor(
        private readonly marketplace: ServerPluginMarketplace,
        private readonly canRestart: boolean,
    ) {
        super();
    }

    /**
     * Output v2: the plan table when other plugins are involved; the confirm `Update <name> from <a> to <b>[ with <n>
     * other plugin(s)]?` (default yes) when it changes anything; a progress done with `Updated ...`; the restart
     * callout and action. Already current: one info line.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const words = getPositionals(command);
        if (words.length !== 1) {
            out.error('Error: name one plugin: admin plugins update <name>[@version]');
            return 1;
        }
        const [name, version] = spec(words[0]);
        const force = flag(command.args?.force);
        const p = await preview(out, command, this.marketplace, 'update', name, version);
        if (p.exit !== undefined) return p.exit;
        const plan = p.plan;
        const asJson = !!command.args?.json;
        const current = plan ? this.marketplace.installedRecords().find((r) => r.name === plan.plugin.name)?.version : undefined;
        const changes = !!plan && plan.plugin.version !== current;
        if (plan && changes && (plan.ok || force)) {
            if (!asJson && planInvolvesOthers(plan)) writePlan(out, plan, current);
            const others = plan.install.length + plan.update.length;
            const question = `Update ${plan.plugin.name} from ${current} to ${plan.plugin.version}${others ? ` with ${others} other plugin(s)` : ''}?`;
            if (!(await confirmed(out, command, question, { defaultYes: true }))) {
                out.info('Not updated.');
                return 0;
            }
        }
        const r = await underProgress(
            out,
            `Updating ${words[0]} ...`,
            () => this.marketplace.updatePlugin(name, version, terminalActor(), { force }),
            (x) => (x.changed === false ? `${x.name} is already at ${x.version}.` : `Updated ${x.name} from ${x.previousVersion} to ${x.version}.`),
            { quiet: asJson },
        );
        if (typeof r === 'number') return r;
        if (asJson) {
            out.text(json(r));
            return 0;
        }
        if (r.changed === false) return 0;
        const withIt = (r.installed ?? []).filter((i) => i.name !== r.name);
        if (withIt.length) out.info(`With the plugins it requires: ${withIt.map((i) => `${i.name} ${i.version}`).join(', ')}.`);
        const actions: CliOutputAction[] = [];
        writeRestart(out, r, actions, this.canRestart);
        writeActions(out, actions);
        return 0;
    }
}

class RemoveProcessor extends CliCommandProcessor {
    command = 'remove';
    destructive = true;
    aliases = ['uninstall'];
    description = 'Removes a server plugin installed from the plugin store after a confirm (--yes skips it; refused while installed plugins require it, unless --force); it runs until a restart';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [PLUGINS_INSTALL_PERMISSION];
    parameters = [forceParam('Remove it (and do not ask)'), dryRunParam, yesParam('Remove'), jsonParam];
    examples = [
        { command: 'admin plugins remove weather', description: 'Asks, then removes it' },
        { command: 'admin plugins remove contacts --dry-run', description: 'Which installed plugins require it' },
        { command: 'admin plugins remove weather --yes', description: 'Without asking' },
    ];

    constructor(
        private readonly marketplace: ServerPluginMarketplace,
        private readonly canRestart: boolean,
    ) {
        super();
    }

    /**
     * Output v2: the plan table when installed plugins require it; the confirm `Remove the server plugin <name>
     * <version>?` (flag `yes`, also `-y` and `--force`; no default: a request that cannot answer needs `--yes`) when
     * the removal can be done; the result line; the restart callout and action.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const words = getPositionals(command);
        if (words.length !== 1) {
            out.error('Error: name one plugin: admin plugins remove <name>');
            return 1;
        }
        const force = flag(command.args?.force);
        const p = await preview(out, command, this.marketplace, 'remove', words[0], undefined);
        if (p.exit !== undefined) return p.exit;
        const plan = p.plan;
        if (plan && (plan.ok || force)) {
            if (!command.args?.json && planInvolvesOthers(plan)) writePlan(out, plan);
            const question = `Remove the server plugin ${plan.plugin.name}${plan.plugin.version ? ` ${plan.plugin.version}` : ''}?`;
            if (!(await confirmed(out, command, question, { alsoYes: ['force'] }))) {
                out.info('Not removed.');
                return 0;
            }
        }
        return storeCall(out, async () => {
            const r = await this.marketplace.removePlugin(words[0], terminalActor(), { force });
            if (command.args?.json) return out.text(json(r));
            out.success(`Removed ${r.name} (${r.package}@${r.version}).`);
            const actions: CliOutputAction[] = [];
            writeRestart(out, r, actions, this.canRestart);
            writeActions(out, actions);
        });
    }
}

/** `admin plugins search|info|installed|install|update|remove`: server plugins from the plugin store. */
export function serverPluginProcessors(marketplace: ServerPluginMarketplace, canRestart = true): CliCommandProcessor[] {
    return [
        new SearchProcessor(marketplace),
        new InfoProcessor(marketplace),
        new InstalledProcessor(marketplace, canRestart),
        new InstallProcessor(marketplace, canRestart),
        new UpdateProcessor(marketplace, canRestart),
        new RemoveProcessor(marketplace, canRestart),
    ];
}
