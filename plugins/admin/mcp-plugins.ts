import {
    getQdCaller,
    isSecretReference,
    QD_SECRET_REFERENCE_PREFIX,
    qdConfigContext,
    isQdConfigError,
    type CliOutputBlock,
    type IQdConfigService,
    type QdConfigContext,
    type QdConfigEntry,
    type QdConfigValue,
} from '@qodalis/server-abstractions';
import { planProblems, planRows, serverStoreStatus } from './commands/admin-server-plugins-command';
import { terminalActor } from './commands/admin-output';
import { ConsoleMarketplaceError } from './services/console-marketplace';
import { PLUGINS_INSTALL_PERMISSION, SERVER_PLUGIN_PLATFORM, ServerPluginMarketplace, type ServerPluginPlan } from './services/server-plugin-marketplace';
import type { AdminMcpTool } from './qd-admin-builder';

type Args = Record<string, unknown>;
type Context = { auth?: { userId?: string; userName?: string; permissions?: string[] } };
type Result = Awaited<ReturnType<AdminMcpTool['call']>>;
type Properties = AdminMcpTool['inputSchema']['properties'];

const ADMIN_ACCESS = 'admin:access';
const RESTART_TEXT = 'Restart the server to apply it: it runs after a restart.';
const RESTART_TITLE = 'Restart required';
const SECRET_MESSAGE = 'is a secret: pass a secret:// reference to a secret of the vault (for example secret://db-password), never the value';

const schema = (properties: Properties, required: string[]): AdminMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const done = (structured: Record<string, unknown>, text: string, blocks?: CliOutputBlock[]): Result => ({ text, structured, isError: false, ...(blocks ? { blocks } : {}) });

/** What a refused store call says: the message (it names the conflicts), with the plan or dependents when the service sent them. */
function refusal(err: ConsoleMarketplaceError): Result {
    return { text: err.message, structured: { error: err.message, status: err.status, ...(err.details ?? {}) }, isError: true };
}

/** Runs a store call: a refusal of the plugin store or of the install is an error result, anything else is thrown. */
async function guarded(fn: () => Promise<Result>): Promise<Result> {
    try {
        return await fn();
    } catch (err) {
        if (err instanceof ConsoleMarketplaceError) return refusal(err);
        throw err;
    }
}

/** The plan as a table block; a callout when it cannot be carried out, and one when the change needs a restart. */
function planBlocks(plan: ServerPluginPlan, from: string | undefined, notes: string[] = []): CliOutputBlock[] {
    const blocks: CliOutputBlock[] = [
        { type: 'table', headers: ['Plugin', 'Action', 'Version', 'From', 'Detail'], rows: planRows(plan, from) as never[][] },
        ...notes.map((value) => ({ type: 'callout' as const, tone: 'info' as const, value })),
    ];
    if (!plan.ok) blocks.push({ type: 'callout', tone: 'danger', title: 'The plan cannot be carried out as is', value: planProblems(plan) });
    // A restart applies the change: not when the plan cannot be carried out, nor when an update changes nothing
    else if (!(plan.action === 'update' && from === plan.plugin.version)) blocks.push({ type: 'callout', tone: 'warning', title: RESTART_TITLE, value: RESTART_TEXT });
    return blocks;
}

/** The context the config service checks permissions with: the caller of the tool, or everyone on a server without sign-in. */
function configContext(context: Context): QdConfigContext {
    const caller = context.auth ?? getQdCaller();
    return qdConfigContext(caller ? { userId: caller.userId, userName: caller.userName, permissions: caller.permissions ?? [] } : undefined, 'mcp');
}

/** A setting as the model sees it: a secret (or any sensitive setting) only says whether it is set, never its value. */
function entryView(section: string, e: QdConfigEntry): Record<string, unknown> {
    const key = `${section}.${e.key}`;
    const base = { key, type: e.type, ...(e.description ? { description: e.description } : {}), ...(e.mutable === false ? { mutable: false } : {}), ...(e.requiresRestart ? { requiresRestart: true } : {}) };
    if (e.type === 'secret' || e.sensitive) return { ...base, secret: true, set: e.isSet === true, ...(e.secretRef ? { secretRef: e.secretRef } : {}) };
    return { ...base, value: e.value !== undefined && e.value !== null ? e.value : (e.default ?? null), default: e.default ?? null, ...(e.source ? { source: e.source } : {}) };
}

/**
 * The plugin tools of the admin plugin: `plugins_search`, `plugins_info`, `plugins_installed`, `plugins_plan` (read), `plugins_install`,
 * `plugins_update`, `plugins_settings_set` (change), `plugins_remove` (destructive) and `plugins_settings_get` (read). Each calls the service the
 * `admin plugins` command uses; the changes have a preview that shows the plan and installs nothing. A secret setting is read as `{ secret, set }` and
 * written only with a `secret://` reference.
 */
export function pluginsMcpProvider(
    marketplace: ServerPluginMarketplace,
    config: IQdConfigService | undefined,
    /** The server's rule for anonymous callers on a server without sign-in (the one the commands and `config_set` apply). */
    refuse: (permissions: string[]) => string | undefined,
): { name: string; getTools(): AdminMcpTool[] } {
    const read = [ADMIN_ACCESS];
    const change = [ADMIN_ACCESS, PLUGINS_INSTALL_PERMISSION];
    const nameArg: Properties = { name: { type: 'string', description: 'The plugin: its name in the Plugin store (for example weather)' } };
    const versionArg: Properties = { version: { type: 'string', description: 'A version; the newest compatible one when left out' } };

    const installedVersion = (name: string) => marketplace.installedRecords().find((r) => r.name === name)?.version;
    const planOf = (action: 'install' | 'update' | 'remove', args: Args) => marketplace.plan(action, str(args.name), action === 'remove' ? undefined : str(args.version));

    /**
     * The plan as the call will really carry it out: `force` turns the plugins an update or a removal breaks from a refusal into what will happen (named in a
     * note, they wait for their dependencies); `withDependencies: false` leaves the required plugins out, and the note says which.
     */
    const asCarriedOut = (action: 'install' | 'update' | 'remove', args: Args, plan: ServerPluginPlan): { plan: ServerPluginPlan; notes: string[] } => {
        if (action === 'install' && args.withDependencies === false) {
            const left = [
                ...[...plan.install, ...plan.update].map((i) => `${i.name} ${i.version}`),
                ...plan.conflicts.filter((c) => c.kind !== 'dependent').map((c) => c.id),
            ];
            const note = `withDependencies is false: only ${plan.plugin.name} is installed${left.length ? `; left out: ${[...new Set(left)].join(', ')}` : ''}. It shows needs-dependencies until the plugins it requires are there.`;
            return { plan: { ...plan, ok: true, install: [], update: [], satisfied: [], capabilities: [], optional: [], conflicts: [], dependents: [] }, notes: [note] };
        }
        if (action === 'update' && args.force === true) {
            const breaking = plan.conflicts.filter((c) => c.reason === 'breaks-dependent');
            if (!breaking.length) return { plan, notes: [] };
            const rest = plan.conflicts.filter((c) => c.reason !== 'breaks-dependent');
            return { plan: { ...plan, conflicts: rest, ok: rest.length === 0 }, notes: breaking.map((c) => `force is true: ${c.message}; it is updated anyway and ${c.id} waits for its dependencies (needs-dependencies).`) };
        }
        if (action === 'remove' && args.force === true && plan.dependents.length) {
            return { plan: { ...plan, ok: true }, notes: plan.dependents.map((d) => `force is true: ${d.name} requires ${plan.plugin.name} (${d.range}); it is removed anyway and ${d.name} waits for its dependencies (needs-dependencies).`) };
        }
        return { plan, notes: [] };
    };

    /** A preview: the plan as blocks; a refusal of the store becomes a callout, nothing is installed. */
    const preview = (action: 'install' | 'update' | 'remove') => async (args: Args) => {
        const refused = refuse([PLUGINS_INSTALL_PERMISSION]);
        if (refused) return { blocks: [{ type: 'callout' as const, tone: 'danger' as const, title: 'Not allowed', value: refused }] };
        try {
            const { plan, notes } = asCarriedOut(action, args, await planOf(action, args));
            return { blocks: planBlocks(plan, action === 'update' ? installedVersion(plan.plugin.name) : undefined, notes) };
        } catch (err) {
            if (err instanceof ConsoleMarketplaceError) return { blocks: [{ type: 'callout' as const, tone: 'danger' as const, title: 'The plugin store refuses it', value: err.message }] };
            throw err;
        }
    };

    /** The config provider that holds a plugin's settings: the one it registered, else a provider named like it (plugins added in code). */
    const settingsProvider = async (plugin: string, context: Context): Promise<string | undefined> => {
        const installed = (await marketplace.installed()).find((p) => p.name === plugin);
        if (installed?.settings) return installed.settings;
        const providers = await config!.list(configContext(context));
        return providers.find((p) => p.id === plugin)?.id;
    };

    const configErrors = (err: unknown): Result | undefined => {
        if (!isQdConfigError(err)) return undefined;
        const body = err.toJSON() as Record<string, unknown>;
        return { text: JSON.stringify(body), structured: body, isError: true };
    };

    const tools: AdminMcpTool[] = [
        {
            name: 'plugins_search',
            description: "Search the Plugin store's server plugins by words (this server's package, version, whether it can be installed); platform: this (default), all, node, python or dotnet",
            inputSchema: schema({ query: { type: 'string', description: 'Words to search for; empty lists plugins' }, platform: { type: 'string', description: 'this (default), all, node, python or dotnet' } }, []),
            requiredPermissions: read,
            annotations: { readOnlyHint: true },
            call: (args) =>
                guarded(async () => {
                    const result = await marketplace.search({ query: str(args.query), pageSize: 50, platform: str(args.platform) });
                    const items = result.items.map((p) => ({ ...serverStoreStatus(p), name: p.name, title: p.title ?? p.name, package: p.platform?.package ?? null, latest: p.platform?.latest ?? null, publisher: p.publisher?.name ?? null, verified: !!p.publisher?.verified }));
                    return done({ items, total: result.total }, `${items.length} of ${result.total} plugin(s)${items.length ? `\n${items.map((i) => `${i.name} ${i.latest ?? ''} (${i.status})`).join('\n')}` : ''}`);
                }),
        },
        {
            name: 'plugins_info',
            description: "One server plugin of the Plugin store: this server's package, its versions with what each needs, the publisher, whether it is installed",
            inputSchema: schema(nameArg, ['name']),
            requiredPermissions: read,
            annotations: { readOnlyHint: true },
            call: (args) =>
                guarded(async () => {
                    const p = await marketplace.details(String(args.name));
                    const versions = (Array.isArray(p.versions) ? p.versions : []).filter((v) => (v.platform ?? SERVER_PLUGIN_PLATFORM) === SERVER_PLUGIN_PLATFORM);
                    const info = {
                        name: p.name,
                        title: p.title ?? p.name,
                        description: p.description ?? null,
                        ...serverStoreStatus(p),
                        package: p.platform?.package ?? null,
                        latest: p.platform?.latest ?? null,
                        installed: p.installed,
                        publisher: p.publisher?.name ?? null,
                        verified: !!p.publisher?.verified,
                        versions,
                    };
                    return done(info, `${info.title} (${info.name}): ${info.status}${info.detail ? `, ${info.detail}` : ''}; latest ${info.latest ?? 'none'}; ${versions.length} version(s)`);
                }),
        },
        {
            name: 'plugins_installed',
            description: 'The server plugins installed from the Plugin store: package, version, status (loaded, pending restart, needs configuration, failed), whether an update is available. The plugins built into this server\'s code are not listed here: server_info names every loaded plugin.',
            inputSchema: schema({}, []),
            requiredPermissions: read,
            annotations: { readOnlyHint: true },
            call: () =>
                guarded(async () => {
                    const plugins = await marketplace.installed({ checkUpdates: true });
                    return done({ plugins }, `${plugins.length} plugin(s) installed${plugins.length ? `\n${plugins.map((p) => `${p.name} ${p.version} (${p.status}${p.updateAvailable ? ', update available' : ''})`).join('\n')}` : ''}`);
                }),
        },
        {
            name: 'plugins_plan',
            description: 'What installing, updating or removing a plugin does: the plugins installed or updated with it, those already there, the conflicts and the plugins that need it; changes nothing',
            inputSchema: schema({ ...nameArg, ...versionArg, action: { type: 'string', enum: ['install', 'update', 'remove'], description: 'install, update or remove' } }, ['name', 'action']),
            requiredPermissions: read,
            annotations: { readOnlyHint: true },
            call: (args) =>
                guarded(async () => {
                    const plan = await planOf(args.action as 'install' | 'update' | 'remove', args);
                    return done({ ...plan }, `${plan.ok ? 'Can be done' : 'Cannot be done as is'}: ${plan.action} ${plan.plugin.name}${plan.plugin.version ? ` ${plan.plugin.version}` : ''}; ${plan.install.length} to install, ${plan.update.length} to update, ${plan.dependents.length} dependent(s), ${plan.conflicts.length} conflict(s)${plan.ok ? '' : `\n${planProblems(plan)}`}`);
                }),
        },
        {
            name: 'plugins_install',
            description: 'Install a server plugin from the Plugin store with the plugins it requires (withDependencies false: alone); refused when the plan has conflicts; it runs after a restart. Show the plan to the person first (the preview)',
            inputSchema: schema({ ...nameArg, ...versionArg, withDependencies: { type: 'boolean', default: true, description: 'Install the plugins it requires too (default true)' } }, ['name']),
            requiredPermissions: change,
            annotations: { readOnlyHint: false, destructiveHint: false },
            preview: preview('install'),
            call: (args) =>
                guarded(async () => {
                    const refused = refuse([PLUGINS_INSTALL_PERMISSION]);
                    if (refused) return { text: refused, isError: true };
                    const r = await marketplace.installPlugin(str(args.name), str(args.version), terminalActor(), { dependencies: args.withDependencies !== false });
                    const withIt = (r.installed ?? []).filter((i) => i.name !== r.name);
                    const text = `Installed ${r.name} ${r.version}${withIt.length ? ` with ${withIt.map((i) => `${i.name} ${i.version}`).join(', ')}` : ''}. ${r.restartRequired ? RESTART_TEXT : 'No restart needed.'}`;
                    return done({ ...r }, text, r.restartRequired ? [{ type: 'callout', tone: 'warning', title: RESTART_TITLE, value: RESTART_TEXT }] : undefined);
                }),
        },
        {
            name: 'plugins_update',
            description: 'Update an installed server plugin to the newest compatible version (or version) with what it requires; refused when installed plugins need the current version, unless force; it runs after a restart',
            inputSchema: schema({ ...nameArg, ...versionArg, force: { type: 'boolean', description: 'Update even when installed plugins require the current version' } }, ['name']),
            requiredPermissions: change,
            annotations: { readOnlyHint: false, destructiveHint: false },
            preview: preview('update'),
            call: (args) =>
                guarded(async () => {
                    const refused = refuse([PLUGINS_INSTALL_PERMISSION]);
                    if (refused) return { text: refused, isError: true };
                    const r = await marketplace.updatePlugin(str(args.name), str(args.version), terminalActor(), { force: args.force === true });
                    if (r.changed === false) return done({ ...r }, `${r.name} is already at ${r.version}.`);
                    return done({ ...r }, `Updated ${r.name} from ${r.previousVersion} to ${r.version}. ${r.restartRequired ? RESTART_TEXT : 'No restart needed.'}`, r.restartRequired ? [{ type: 'callout', tone: 'warning', title: RESTART_TITLE, value: RESTART_TEXT }] : undefined);
                }),
        },
        {
            name: 'plugins_remove',
            description: 'Remove a server plugin installed from the Plugin store; refused while installed plugins require it, unless force; it runs until a restart. Cannot be undone',
            inputSchema: schema({ ...nameArg, force: { type: 'boolean', description: 'Remove it even when installed plugins require it' } }, ['name']),
            requiredPermissions: change,
            annotations: { readOnlyHint: false, destructiveHint: true },
            preview: preview('remove'),
            call: (args) =>
                guarded(async () => {
                    const refused = refuse([PLUGINS_INSTALL_PERMISSION]);
                    if (refused) return { text: refused, isError: true };
                    const r = await marketplace.removePlugin(str(args.name), terminalActor(), { force: args.force === true });
                    return done({ ...r }, `Removed ${r.name} (${r.package}@${r.version}). ${r.restartRequired ? RESTART_TEXT : 'No restart needed.'}`, r.restartRequired ? [{ type: 'callout', tone: 'warning', title: RESTART_TITLE, value: RESTART_TEXT }] : undefined);
                }),
        },
    ];

    if (config) {
        tools.push(
            {
                name: 'plugins_settings_get',
                description: "The settings of a plugin as <section>.<key>: value, default, type; a secret shows only { secret: true, set } and never its value",
                inputSchema: schema({ plugin: { type: 'string', description: 'The plugin (plugins_installed)' }, section: { type: 'string', description: 'Only this section (optional)' } }, ['plugin']),
                requiredPermissions: [ADMIN_ACCESS, 'config:read'],
                annotations: { readOnlyHint: true },
                call: (args, context) =>
                    guarded(async () => {
                        const plugin = String(args.plugin);
                        const provider = await settingsProvider(plugin, context);
                        if (!provider) return { text: `${plugin} has no settings (not installed, not loaded, or it registers none)`, isError: true };
                        try {
                            const view = await config.get(provider, configContext(context));
                            const sections = view.sections.filter((s) => args.section === undefined || s.id === args.section);
                            const settings = sections.flatMap((s) => s.entries.map((e) => entryView(s.id, e)));
                            const values: Record<string, unknown> = {};
                            for (const s of settings) values[s.key as string] = s.secret ? { secret: true, set: s.set } : s.value;
                            return done({ plugin, provider, values, settings }, `${plugin}: ${settings.length} setting(s)\n${settings.map((s) => `${s.key} = ${s.secret ? (s.set ? '(secret, set)' : '(secret, not set)') : JSON.stringify(s.value)}`).join('\n')}`);
                        } catch (err) {
                            const known = configErrors(err);
                            if (known) return known;
                            throw err;
                        }
                    }),
            },
            {
                name: 'plugins_settings_set',
                description:
                    'Change settings of a plugin: values maps <section>.<key> to the new value (null resets to the default). A secret setting takes only a secret:// reference to a secret of the vault, never the value; answers per-key errors when invalid',
                inputSchema: schema({ plugin: { type: 'string', description: 'The plugin (plugins_installed)' }, values: { type: 'object', description: '<section>.<key> to the new value' } }, ['plugin', 'values']),
                requiredPermissions: [ADMIN_ACCESS, 'config:write'],
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                call: (args, context) =>
                    guarded(async () => {
                        const refused = refuse(['config:write']);
                        if (refused) return { text: refused, isError: true };
                        const plugin = String(args.plugin);
                        const provider = await settingsProvider(plugin, context);
                        if (!provider) return { text: `${plugin} has no settings (not installed, not loaded, or it registers none)`, isError: true };
                        // The assistant's own settings: the provider the plugin resolves to counts, not only the name it was asked by
                        if (/^ai(-.+)?$/i.test(provider)) return { text: 'The assistant cannot change its own settings.', isError: true };
                        const values = (args.values ?? {}) as Record<string, unknown>;
                        const ctx = configContext(context);
                        try {
                            const view = await config.get(provider, ctx);
                            const bySection = new Map<string, Record<string, QdConfigValue>>();
                            const problems: Record<string, string> = {};
                            for (const [path, value] of Object.entries(values)) {
                                const dot = path.indexOf('.');
                                const sectionId = dot > 0 ? path.slice(0, dot) : view.sections.length === 1 ? view.sections[0].id : undefined;
                                const key = dot > 0 ? path.slice(dot + 1) : path;
                                const entry = view.sections.find((s) => s.id === sectionId)?.entries.find((e) => e.key === key);
                                if (!sectionId || !entry) {
                                    problems[path] = `unknown setting of ${plugin}: write <section>.<key>`;
                                    continue;
                                }
                                let next = value as QdConfigValue;
                                if (entry.type === 'secret' || entry.sensitive) {
                                    if (value === null) next = null;
                                    else if (isSecretReference(value)) next = { secretRef: value.slice(QD_SECRET_REFERENCE_PREFIX.length) };
                                    else {
                                        problems[path] = `${key} ${SECRET_MESSAGE}`;
                                        continue;
                                    }
                                }
                                bySection.set(sectionId, { ...(bySection.get(sectionId) ?? {}), [key]: next });
                            }
                            if (Object.keys(problems).length) return { text: `nothing changed: ${Object.entries(problems).map(([k, m]) => `${k}: ${m}`).join('; ')}`, structured: { errors: problems }, isError: true };
                            if (bySection.size === 0) return { text: 'nothing to change: values is empty', isError: true };
                            const changed: string[] = [];
                            let restart = false;
                            for (const [sectionId, changes] of bySection) {
                                const result = await config.update(provider, sectionId, { changes }, ctx);
                                changed.push(...Object.keys(changes).map((k) => `${sectionId}.${k}`));
                                restart ||= (result as { requiresRestart?: boolean }).requiresRestart === true;
                            }
                            return done({ plugin, provider, changed, ...(restart ? { requiresRestart: true } : {}) }, `Changed ${changed.join(', ')}${restart ? '. A restart is needed to apply it.' : '.'}`);
                        } catch (err) {
                            const known = configErrors(err);
                            if (known) return known;
                            throw err;
                        }
                    }),
            },
        );
    }

    return { name: 'plugins', getTools: () => tools };
}
