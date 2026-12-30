import {
    QdConfigError,
    hasQdPermission,
    isQdConfigSecretRef,
    parsePluginSetupManifest,
    pluginSetupPlan,
    qdConfigConditionHolds,
    qdPluginSetupSecretName,
    validateQdConfigValue,
    type IQdConfigService,
    type QdConfigContext,
    type QdConfigEntryView,
    type QdConfigValue,
    type QdPluginSetupAnswer,
    type QdPluginSetupManifest,
    type QdPluginSetupStepId,
    type QdPluginConfigManifestEntry,
    type QdServerPluginRecord,
} from '@qodalis/server-abstractions';
import { ConsoleMarketplaceActor, ConsoleMarketplaceError } from './console-marketplace';
import type { ServerPluginMarketplace } from './server-plugin-marketplace';

/** The permission that lets a caller change a group (the permissions step is only offered with it). */
const GROUPS_UPDATE = 'groups:update';
/** The group whose permissions never change. */
const ADMIN_GROUP = 'admin';
/** The users plugin's answer to a group write when the host application manages the groups. */
const GROUPS_READ_ONLY_MESSAGE = 'Groups are managed by the host application';

/** What the wizard sends and gets back; the same shapes on the three servers (spec 2026-12-30-plugin-setup-wizard-design.md). */
export interface PluginSetupView {
    name: string;
    title: string;
    state: 'pending' | 'skipped' | 'done';
    intro?: string;
    docs?: string;
    steps: Array<{ id: QdPluginSetupStepId; keys: string[] }>;
    entries: QdConfigEntryView[];
    missing: string[];
    permissions?: Array<{ name: string; description?: string; groups: string[]; suggested: string[] }>;
    groups?: Array<{ name: string; description?: string }>;
    applied: boolean;
    preload: boolean;
    restartRequired: boolean;
}

export interface PluginSetupSave {
    values?: Record<string, unknown>;
    grants?: Record<string, string[]>;
    finish?: boolean;
}

/** Who asks: the actor, their permissions and language. */
export interface PluginSetupCaller extends ConsoleMarketplaceActor {
    permissions: readonly string[];
    language?: string;
}

interface DirectoryGroup {
    name: string;
    description?: string;
    permissions: string[];
    builtIn?: boolean;
}

/** The users plugin's directory service (`pluginServices.get('users').directory`), as far as the wizard uses it. */
export interface PluginSetupDirectory {
    listGroups(): Promise<DirectoryGroup[]>;
    getGroupOr404(name: string): Promise<DirectoryGroup>;
    updateGroup(group: DirectoryGroup, body: Record<string, unknown>, caller: { id: string; name: string; permissions: string[] }): Promise<unknown>;
}

export interface PluginSetupDeps {
    marketplace: ServerPluginMarketplace;
    config: () => IQdConfigService | undefined;
    secrets: () => {
        set(name: string, value: string, options?: { owner?: string | null; by?: string }): Promise<unknown>;
        delete(name: string): Promise<boolean>;
        describe(name: string): Promise<unknown>;
    } | undefined;
    connections: () => {
        get(name: string): { kind: string; type: string; isDefault?: boolean } | undefined;
        resolveDeclared(declaration: unknown, value: string): { name: string; type: string } | undefined;
    } | undefined;
    directory: () => PluginSetupDirectory | undefined;
    /** The host application manages the groups (the users plugin's `readOnlyGroups`): no permissions step, no grants. */
    groupsReadOnly?: () => boolean;
    logger?: { warn(message: string): void };
}

const SYSTEM_CONTEXT: QdConfigContext = { caller: { userName: 'plugin setup' }, hasPermission: () => true, via: 'api' };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const emptyValue = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0);
const isSecretEntry = (e: { type: string; sensitive?: boolean }): boolean => e.type === 'secret' || e.sensitive === true;

/** The intro for a language: `intros['ro-RO']`, then `intros['ro']`, then `intro`. */
function pickIntro(setup: QdPluginSetupManifest | undefined, language: string | undefined): string | undefined {
    if (!setup) return undefined;
    const wanted = (language ?? '')
        .split(',')
        .map((part) => part.split(';')[0].trim().toLowerCase())
        .filter(Boolean);
    for (const tag of wanted) {
        const exact = Object.entries(setup.intros ?? {}).find(([k]) => k.toLowerCase() === tag);
        if (exact) return exact[1];
        const base = Object.entries(setup.intros ?? {}).find(([k]) => k.toLowerCase() === tag.split('-')[0]);
        if (base) return base[1];
    }
    return setup.intro;
}

/**
 * The setup wizard of a server plugin installed from the Plugin store: the plan derived from its package's settings
 * (`pluginSetupPlan`), the answers (written to the plugin's settings once it has loaded, kept in
 * `setup-answers.json` and applied when it loads before that), grants to groups, and where the wizard stands.
 */
export class PluginSetupService {
    constructor(private readonly deps: PluginSetupDeps) {}

    private get plugins() {
        return this.deps.marketplace;
    }

    // ------------------------------------------------------------------ reading

    /** The plan and the current state (`GET /installed/{name}/setup`). */
    async view(name: string, caller: PluginSetupCaller): Promise<PluginSetupView> {
        const { record, qodalis } = this.target(name);
        return this.build(record, qodalis, caller);
    }

    private target(name: string): { record: QdServerPluginRecord; qodalis: Record<string, unknown> } {
        const record = this.plugins.installedRecord(name);
        if (!record) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
        const qodalis = this.plugins.packageManifest(record);
        if (!record.setup || !qodalis || !pluginSetupPlan(qodalis).hasSetup) throw new ConsoleMarketplaceError(404, `${name} has no setup`, undefined, { code: 'no-setup' });
        return { record, qodalis };
    }

    private manifestEntries(qodalis: Record<string, unknown>): QdPluginConfigManifestEntry[] {
        const config = qodalis.config;
        const entries = isObject(config) && Array.isArray(config.entries) ? config.entries : [];
        const seen = new Set<string>();
        return entries.filter((e): e is QdPluginConfigManifestEntry => isObject(e) && typeof e.key === 'string' && e.key !== '' && !seen.has(e.key) && !!seen.add(e.key));
    }

    /** The loaded plugin's settings provider id, when this process runs it and it registered one. */
    private loadedProvider(record: QdServerPluginRecord): string | undefined {
        const state = this.plugins.loadedState(record.name);
        return state && state.version === record.version ? state.settings : undefined;
    }

    private isEarlyUnloaded(record: QdServerPluginRecord, qodalis: Record<string, unknown>): boolean {
        if (this.plugins.loadedState(record.name)) return false;
        const plugins = this.plugins.serverPlugins;
        const order = typeof qodalis.order === 'number' && Number.isFinite(qodalis.order) ? qodalis.order : 50;
        return plugins.isEarlyOrder?.(order) === true;
    }

    private async build(record: QdServerPluginRecord, qodalis: Record<string, unknown>, caller: PluginSetupCaller): Promise<PluginSetupView> {
        const setup = parsePluginSetupManifest(qodalis.setup);
        const directory = this.deps.directory();
        const canGroups = hasQdPermission(caller.permissions, GROUPS_UPDATE) && !this.deps.groupsReadOnly?.();
        const plan = pluginSetupPlan(qodalis, { usersPlugin: !!directory, canUpdateGroups: canGroups, held: caller.permissions as string[] });
        const provider = this.loadedProvider(record);
        const kept = this.plugins.serverPlugins.setupAnswers?.get(record.name) ?? {};
        const wanted = new Set(plan.steps.filter((s) => s.id !== 'permissions').flatMap((s) => s.keys));
        const manifest = this.manifestEntries(qodalis).filter((e) => wanted.has(e.key));
        let entries: QdConfigEntryView[];
        if (provider) entries = await this.loadedEntries(provider, wanted, manifest);
        else entries = manifest.map((e) => this.keptEntry(e, kept[e.key]));
        const order = new Map([...wanted].map((k, i) => [k, i]));
        entries.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
        const view: PluginSetupView = {
            name: record.name,
            title: record.title ?? record.name,
            state: record.setup!.state,
            ...(pickIntro(setup, caller.language) ? { intro: pickIntro(setup, caller.language) } : {}),
            ...(setup?.docs ? { docs: setup.docs } : {}),
            steps: plan.steps.map((s) => ({ id: s.id, keys: [...s.keys] })),
            entries,
            missing: this.missing(entries),
            applied: !!provider,
            preload: !this.isEarlyUnloaded(record, qodalis),
            restartRequired: this.plugins.restartPendingFor(record.name) || this.plugins.view(record).status === 'needs-configuration',
        };
        if (plan.steps.some((s) => s.id === 'permissions') && directory) {
            const groups = (await directory.listGroups()).filter((g) => g.name.toLowerCase() !== ADMIN_GROUP);
            const names = new Set(groups.map((g) => g.name));
            const allowed = new Set(plan.steps.find((s) => s.id === 'permissions')!.keys);
            view.permissions = (setup?.permissions ?? [])
                .filter((p) => allowed.has(p.name))
                .map((p) => ({
                    name: p.name,
                    ...(p.description ? { description: p.description } : {}),
                    groups: groups.filter((g) => hasQdPermission(g.permissions, p.name)).map((g) => g.name),
                    suggested: p.groups.filter((g) => names.has(g)),
                }));
            view.groups = groups.map((g) => ({ name: g.name, ...(g.description ? { description: g.description } : {}) }));
        }
        return view;
    }

    /** A loaded plugin's entries: its provider's views of the wanted keys (one entry per key; a key two sections declare is the first). */
    private async loadedEntries(provider: string, wanted: Set<string>, manifest: QdPluginConfigManifestEntry[]): Promise<QdConfigEntryView[]> {
        const config = this.deps.config();
        const out = new Map<string, QdConfigEntryView>();
        if (config) {
            const view = await config.get(provider, SYSTEM_CONTEXT).catch(() => undefined);
            for (const section of view?.sections ?? []) for (const entry of section.entries) if (wanted.has(entry.key) && !out.has(entry.key)) out.set(entry.key, entry);
        }
        // A key the provider does not declare (the manifest says more than the entry asks for) stays as the manifest says
        for (const e of manifest) if (!out.has(e.key)) out.set(e.key, this.keptEntry(e, undefined));
        return [...out.values()];
    }

    /** An entry of a plugin that has not loaded: the manifest's declaration with the kept answer over its default. */
    private keptEntry(e: QdPluginConfigManifestEntry, answer: QdPluginSetupAnswer | undefined): QdConfigEntryView {
        const sensitive = isSecretEntry(e);
        const typed = answer && 'value' in answer ? answer.value : undefined;
        const value = sensitive ? null : (typed ?? e.default ?? null);
        const resolved = e.type === 'connection' ? this.resolveConnection(e, typeof value === 'string' ? value : '') : undefined;
        return {
            key: e.key,
            label: e.label ?? e.key,
            description: e.description ?? '',
            type: e.type,
            value,
            default: sensitive ? null : (e.default ?? null),
            source: 'default',
            origin: answer ? 'setting' : 'default',
            mutable: true,
            requiresRestart: e.requiresRestart === true,
            sensitive,
            ...(sensitive ? { isSet: !!answer } : {}),
            ...(e.validation ? { validation: e.validation } : {}),
            ...(e.required ? { required: true } : {}),
            ...(e.editor ? { editor: e.editor } : {}),
            ...(sensitive && answer && 'secretRef' in answer ? { secretRef: answer.secretRef } : {}),
            ...(e.choices ? { choices: e.choices } : {}),
            ...(e.connection ? { connection: e.connection } : {}),
            ...(resolved !== undefined ? { resolved } : {}),
            ...(e.placeholder !== undefined ? { placeholder: e.placeholder } : {}),
            ...(e.unit !== undefined ? { unit: e.unit } : {}),
            ...(e.group !== undefined ? { group: e.group } : {}),
            ...(e.advanced ? { advanced: true } : {}),
            ...(e.visibleWhen ? { visibleWhen: e.visibleWhen } : {}),
            ...(e.items ? { items: e.items } : {}),
        } as QdConfigEntryView;
    }

    private resolveConnection(e: QdPluginConfigManifestEntry, value: string): QdConfigEntryView['resolved'] {
        const connections = this.deps.connections();
        if (!connections || !e.connection) return null;
        try {
            const r = connections.resolveDeclared(e.connection, value);
            return r ? { name: r.name, type: r.type, isDefault: connections.get(r.name)?.isDefault === true } : null;
        } catch {
            return null;
        }
    }

    /** The required entries with no value yet (those hidden by `visibleWhen` are not required). */
    private missing(entries: QdConfigEntryView[]): string[] {
        const valueOf = (key: string): QdConfigValue | undefined => entries.find((e) => e.key === key)?.value ?? undefined;
        return entries
            .filter((e) => e.required === true && (!e.visibleWhen || qdConfigConditionHolds(e.visibleWhen, valueOf)))
            .filter((e) => {
                if (e.sensitive) return e.isSet !== true;
                return emptyValue(e.value);
            })
            .map((e) => e.key);
    }

    // ------------------------------------------------------------------ writing

    /** Saves answers and grants; with `finish`, marks the wizard done when nothing is missing (`PUT /installed/{name}/setup`). */
    save(name: string, body: unknown, caller: PluginSetupCaller): Promise<PluginSetupView> {
        return this.plugins.runExclusive(async () => {
            const { record, qodalis } = this.target(name);
            const input = this.parse(body);
            // Before anything is saved: the group routes' own refusal
            if (this.deps.groupsReadOnly?.() && Object.values(input.grants).some((g) => g.length > 0)) throw new ConsoleMarketplaceError(501, GROUPS_READ_ONLY_MESSAGE);
            const entries = this.manifestEntries(qodalis);
            const changedKeys = await this.saveValues(record, qodalis, entries, input.values, caller);
            const granted = await this.saveGrants(qodalis, input.grants, caller);
            let view = await this.build(record, qodalis, caller);
            if (input.finish) {
                if (view.missing.length > 0) {
                    await this.audit(caller, record, changedKeys, granted, false);
                    throw new ConsoleMarketplaceError(400, 'setup-incomplete', undefined, { code: 'setup-incomplete', missing: view.missing });
                }
                if (record.setup!.state !== 'done') await this.setState(record, 'done', caller);
                view = { ...view, state: 'done' };
            }
            await this.audit(caller, record, changedKeys, granted, input.finish === true);
            return view;
        });
    }

    /** Marks the wizard skipped (`POST /installed/{name}/setup/skip`); a finished one stays done. */
    skip(name: string, caller: PluginSetupCaller): Promise<PluginSetupView> {
        return this.plugins.runExclusive(async () => {
            const { record, qodalis } = this.target(name);
            if (record.setup!.state === 'pending') {
                await this.setState(record, 'skipped', caller);
                await this.plugins.auditSetup(caller, record, { skipped: true, keys: [] }, `${record.name}: setup skipped`);
            }
            return this.build(this.plugins.installedRecord(name) ?? record, qodalis, caller);
        });
    }

    private parse(body: unknown): { values: Record<string, unknown>; grants: Record<string, string[]>; finish: boolean } {
        const b = body === undefined || body === null ? {} : body;
        if (!isObject(b)) throw new ConsoleMarketplaceError(400, 'the body must be an object');
        const values = b.values ?? {};
        if (!isObject(values)) throw new ConsoleMarketplaceError(400, 'values must be an object');
        const grants = b.grants ?? {};
        if (!isObject(grants)) throw new ConsoleMarketplaceError(400, 'grants must be an object');
        const parsed: Record<string, string[]> = {};
        for (const [permission, groups] of Object.entries(grants)) {
            if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string')) throw new ConsoleMarketplaceError(400, `grants.${permission} must be a list of group names`);
            parsed[permission] = [...new Set(groups as string[])];
        }
        if (b.finish !== undefined && typeof b.finish !== 'boolean') throw new ConsoleMarketplaceError(400, 'finish must be true or false');
        return { values, grants: parsed, finish: b.finish === true };
    }

    /** Validates then writes the answers (to the loaded plugin's settings, or kept until it loads); the keys that changed. */
    private async saveValues(record: QdServerPluginRecord, qodalis: Record<string, unknown>, entries: QdPluginConfigManifestEntry[], values: Record<string, unknown>, _caller: PluginSetupCaller): Promise<string[]> {
        const keys = Object.keys(values);
        if (keys.length === 0) return [];
        const provider = this.loadedProvider(record);
        const plan = pluginSetupPlan(qodalis);
        const offered = new Set(plan.steps.flatMap((s) => (s.id === 'permissions' ? [] : s.keys)));
        if (!provider && this.isEarlyUnloaded(record, qodalis)) {
            throw new ConsoleMarketplaceError(409, `${record.name} has to load once before it can be set up: restart the server`, undefined, { code: 'needs-load' });
        }
        const errors: Record<string, string> = {};
        for (const key of keys) {
            const entry = entries.find((e) => e.key === key);
            if (!entry || !offered.has(key)) errors[key] = 'unknown setting';
            else {
                const problem = await this.check(entry, values[key]);
                if (problem) errors[key] = problem;
            }
        }
        if (Object.keys(errors).length > 0) throw new ConsoleMarketplaceError(400, 'validation failed', errors);
        if (provider) {
            await this.writeLoaded(provider, values);
            return keys;
        }
        await this.keep(record, entries, values);
        return keys;
    }

    /** The manifest entry's rules on a value: the message, or undefined. `null` clears. */
    private async check(entry: QdPluginConfigManifestEntry, value: unknown): Promise<string | undefined> {
        if (value === null) return undefined;
        if (isQdConfigSecretRef(value)) {
            if (entry.type !== 'secret') return 'must not be a secret reference';
            const secrets = this.deps.secrets();
            if (!secrets) return 'the secrets vault is not available';
            return (await secrets.describe(value.secretRef).catch(() => undefined)) ? undefined : 'that secret does not exist or you may not use it';
        }
        if (isSecretEntry(entry)) return typeof value === 'string' ? undefined : 'must be a text';
        const error = validateQdConfigValue({ type: entry.type, validation: entry.validation, default: entry.default, connection: entry.connection, items: entry.items } as never, value);
        if (error) return error;
        if (entry.type === 'connection' && typeof value === 'string' && value !== '' && value !== 'none') {
            const connections = this.deps.connections();
            const record = connections?.get(value);
            if (!record) return `there is no connection ${value}`;
            if (entry.connection?.kind && record.kind !== entry.connection.kind) return `${value} is a ${record.kind} connection, this setting needs a ${entry.connection.kind} one`;
            if (entry.connection?.types?.length && !entry.connection.types.includes(record.type)) return `${value} is a ${record.type} connection, this setting needs ${entry.connection.types.join(' or ')}`;
        }
        return undefined;
    }

    /** The loaded plugin: through the config service, to the section that declares each key (validation, secrets and audit hold). */
    private async writeLoaded(provider: string, values: Record<string, unknown>): Promise<void> {
        const config = this.deps.config();
        if (!config) throw new ConsoleMarketplaceError(503, 'the settings are not available');
        const view = await config.get(provider, SYSTEM_CONTEXT);
        const bySection = new Map<string, Record<string, QdConfigValue>>();
        const errors: Record<string, string> = {};
        for (const [key, value] of Object.entries(values)) {
            const sections = view.sections.filter((s) => s.entries.some((e) => e.key === key));
            if (sections.length !== 1) {
                errors[key] = sections.length === 0 ? 'the plugin does not declare this setting' : 'declared in more than one section';
                continue;
            }
            const changes = bySection.get(sections[0].id) ?? {};
            changes[key] = value as QdConfigValue;
            bySection.set(sections[0].id, changes);
        }
        if (Object.keys(errors).length > 0) throw new ConsoleMarketplaceError(400, 'validation failed', errors);
        for (const [sectionId, changes] of bySection) {
            try {
                await config.update(provider, sectionId, { changes }, SYSTEM_CONTEXT);
            } catch (err) {
                if (err instanceof QdConfigError || (err as Error)?.name === 'QdConfigError') {
                    const e = err as QdConfigError;
                    throw new ConsoleMarketplaceError(e.status, e.message, e.errors);
                }
                throw err;
            }
        }
    }

    /** Before the plugin has loaded: kept in `setup-answers.json`; a typed secret goes to the vault at once, the file holds only its name. */
    private async keep(record: QdServerPluginRecord, entries: QdPluginConfigManifestEntry[], values: Record<string, unknown>): Promise<void> {
        const answers = this.plugins.serverPlugins.setupAnswers;
        if (!answers) throw new ConsoleMarketplaceError(503, 'the setup answers cannot be kept on this server');
        const secrets = this.deps.secrets();
        const next: Record<string, QdPluginSetupAnswer | null> = {};
        const written: string[] = [];
        const stale: string[] = [];
        const before = answers.get(record.name);
        try {
            for (const [key, value] of Object.entries(values)) {
                const entry = entries.find((e) => e.key === key)!;
                const old = before[key];
                if (old && 'secret' in old) stale.push(old.secret);
                if (value === null) next[key] = null;
                else if (isQdConfigSecretRef(value)) next[key] = { secretRef: value.secretRef };
                else if (isSecretEntry(entry)) {
                    if (!secrets) throw new ConsoleMarketplaceError(409, 'the secrets vault is not available', undefined, { code: 'vault-read-only' });
                    const name = qdPluginSetupSecretName(record.name, key);
                    await secrets.set(name, value as string, { owner: record.name, by: 'plugin setup' });
                    written.push(name);
                    next[key] = { secret: name };
                } else next[key] = { value: value as QdConfigValue };
            }
            await answers.put(record.name, next);
        } catch (err) {
            // Nothing of this step is kept
            for (const name of written) await secrets?.delete(name).catch(() => undefined);
            const code = (err as { code?: string })?.code;
            if (err instanceof ConsoleMarketplaceError) throw err;
            if (code === 'no_key') throw new ConsoleMarketplaceError(409, (err as Error).message, undefined, { code: 'vault-read-only' });
            throw err;
        }
        // A replaced typed secret that is no longer used
        const used = new Set(Object.values(next).flatMap((a) => (a && 'secret' in a ? [a.secret] : [])));
        for (const name of stale) if (!used.has(name)) await secrets?.delete(name).catch(() => undefined);
    }

    /** Grants: only the permissions the manifest names, to groups other than `admin`, through the users plugin's group service as the caller. */
    private async saveGrants(qodalis: Record<string, unknown>, grants: Record<string, string[]>, caller: PluginSetupCaller): Promise<string[]> {
        const names = Object.keys(grants).filter((p) => grants[p].length > 0);
        if (names.length === 0) return [];
        const directory = this.deps.directory();
        if (!directory) throw new ConsoleMarketplaceError(400, 'this server has no users plugin: there are no groups to grant to');
        if (!hasQdPermission(caller.permissions, GROUPS_UPDATE)) throw new ConsoleMarketplaceError(403, `forbidden: missing permission ${GROUPS_UPDATE}`);
        const declared = parsePluginSetupManifest(qodalis.setup)?.permissions ?? [];
        const errors: Record<string, string> = {};
        for (const permission of names) {
            if (!declared.some((p) => p.name === permission)) errors[permission] = 'this plugin does not ask for this permission';
            else if (!hasQdPermission(caller.permissions, permission)) errors[permission] = 'you do not hold this permission';
            else if (grants[permission].some((g) => g.toLowerCase() === ADMIN_GROUP)) errors[permission] = 'the admin group cannot be changed';
        }
        if (Object.keys(errors).length > 0) throw new ConsoleMarketplaceError(400, 'validation failed', errors);
        // Group by group: the service replaces a group's list, so read it and add (never remove)
        const byGroup = new Map<string, string[]>();
        for (const permission of names) for (const group of grants[permission]) byGroup.set(group, [...(byGroup.get(group) ?? []), permission]);
        const done: string[] = [];
        for (const [groupName, add] of byGroup) {
            try {
                const group = await directory.getGroupOr404(groupName);
                const merged = [...new Set([...(group.permissions ?? []), ...add])];
                if (merged.length === (group.permissions ?? []).length) continue;
                await directory.updateGroup(group, { permissions: merged }, { id: caller.userId ?? '', name: caller.userName, permissions: [...caller.permissions] });
                done.push(...add.map((p) => `${p}->${groupName}`));
            } catch (err) {
                const status = (err as { status?: number })?.status;
                if (typeof status === 'number') throw new ConsoleMarketplaceError(status, (err as Error).message);
                throw err;
            }
        }
        return done;
    }

    private async setState(record: QdServerPluginRecord, state: 'skipped' | 'done', caller: PluginSetupCaller): Promise<void> {
        const records = this.plugins.serverPlugins.records().map((r) => (r.name === record.name ? { ...r, setup: { state, at: new Date().toISOString(), by: caller.userName } } : r));
        await this.plugins.serverPlugins.save(records);
    }

    private audit(caller: PluginSetupCaller, record: QdServerPluginRecord, keys: string[], grants: string[], finish: boolean): Promise<void> {
        return this.plugins.auditSetup(caller, record, { keys, ...(grants.length ? { grants } : {}), ...(finish ? { finish: true } : {}) }, `${record.name}: ${keys.length} setting(s)${grants.length ? `, ${grants.length} grant(s)` : ''}${finish ? ', finished' : ''}`);
    }
}
