/**
 * Flow definition sources (contract section 12 on top of 2026-12-20-report-definition-sources-design.md): flows from
 * code, files, a directory, a package or a source another plugin shares. The loading, diffing, watching and error
 * handling is the shared `DefinitionSourceSync` of the abstractions; this file reads flows from the items
 * (`readFlowYaml`) and applies them to the store through the service.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import {
    DefinitionReloadError,
    DefinitionSourceError,
    type DefinitionResolveResult,
    DefinitionSourceNotFoundError,
    DefinitionSourceSync,
    directorySource,
    filesSource,
    packageSource,
    sanitizeSourceId,
    type CliAttentionItemInput,
    type CliPluginLogger,
    type DefinitionSource,
    type DefinitionSourceState,
    type ICliEventBus,
    type ICliNotifications,
    type ResolvedDefinition,
} from '@qodalis/cli-server-abstractions';
import { FlowsError } from './errors';
import { stable, type FlowsService } from './service';
import type { FlowDefinition } from './model';
import type { FlowsStore } from './store';

/** What a source's `load` returns: YAML or JSON text, or an object in the document form; `detail` names where it came from. */
export interface FlowSourceItem {
    text?: string;
    definition?: object;
    detail: string;
}

/** A flow definition source (the abstractions' source with flow items). */
export type IFlowDefinitionSource = DefinitionSource<FlowSourceItem>;

export const FLOW_FILE_EXTENSIONS = ['.flow.yaml', '.flow.yml', '.flow.json'] as const;
export const SOURCE_ATTENTION_KIND = 'flows.source';
export const SOURCE_NOTIFICATION_PREFIX = 'flows:source:';
export const SOURCE_ERROR_EVENT = 'flow:source-error';
/** The source id of flows added with `addFlow`. */
export const CODE_SOURCE = 'code';

interface SourceFlow {
    name: string;
    title: string;
    description: string;
    enabled?: boolean;
    definition: FlowDefinition;
    detail: string | null;
}

export interface FlowSourcesOptions {
    service: FlowsService;
    store: FlowsStore;
    publish(type: string, data: Record<string, unknown>, audience?: { permission?: string }): void | Promise<void>;
    notifications?(): ICliNotifications | undefined;
    logger?: CliPluginLogger;
    clock?(): Date;
    stateDir?: string;
    watchDebounceMs?: number;
}

export interface FlowSourceRow {
    id: string;
    title: string;
    kind: string;
    mode: 'code' | 'seed';
    flows: number;
    lastLoadedAt?: string;
    error?: string;
    faults?: Array<{ item: string; message: string }>;
    reloadable: boolean;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export class FlowSources {
    private readonly sync: DefinitionSourceSync<FlowSourceItem, SourceFlow>;
    private readonly codeItems: FlowSourceItem[] = [];
    private seeded?: Map<string, Set<string>>;
    private seededWrite: Promise<unknown> = Promise.resolve();
    private readonly warned = new Set<string>();
    private started = false;

    constructor(private readonly options: FlowSourcesOptions) {
        this.sync = new DefinitionSourceSync<FlowSourceItem, SourceFlow>({
            label: 'Flows',
            logger: options.logger,
            now: options.clock,
            stateDir: options.stateDir,
            watchDebounceMs: options.watchDebounceMs,
            resolve: (context) => this.resolve(context),
            apply: (context) => this.apply(context),
            onError: ({ source, message, startup }) => this.raise(source, message, startup),
            onRecovered: ({ source }) => void this.options.notifications?.()?.resolve(`${SOURCE_NOTIFICATION_PREFIX}${source}`),
            onRemoved: ({ source, removed }) => this.options.service.markSourceFlowsMissing(source, removed.map((d) => d.key)),
        });
        this.sync.add({
            id: CODE_SOURCE,
            title: CODE_SOURCE,
            kind: 'code',
            mode: 'code',
            load: async () => [...this.codeItems],
        });
    }

    // ------------------------------------------------------------ registration

    /** A flow written in code: YAML text or an object in the document form. */
    addCode(yamlOrObject: string | object): void {
        const detail = `code[${this.codeItems.length}]`;
        this.codeItems.push(typeof yamlOrObject === 'string' ? { text: yamlOrObject, detail } : { definition: yamlOrObject, detail });
    }

    /** Adds a source before the start; it loads with the others. */
    add(source: IFlowDefinitionSource, group?: string): void {
        FlowSources.checkId(source);
        this.sync.add(source, group);
    }

    /** Adds a source after the start: loaded at once with reload semantics (a fault is reported, not thrown). */
    async addLate(source: IFlowDefinitionSource, group?: string): Promise<void> {
        FlowSources.checkId(source);
        if (this.started) await this.sync.addLate(source, group);
        else this.sync.add(source, group);
    }

    private static checkId(source: IFlowDefinitionSource): void {
        if (source?.id === CODE_SOURCE || source?.id === 'ui') throw new Error(`the definition source id "${source.id}" is reserved`);
    }

    /** Removes the sources of a group (a plugin that went away); their flows are marked missing. */
    removeGroup(group: string): Promise<void> {
        return this.sync.removeGroup(group);
    }

    hasSource(id: string): boolean {
        return this.sync.has(id);
    }

    private settingsFactory?: () => { signature: string; sources: IFlowDefinitionSource[] };
    private settingsSignature?: string;

    /** The sources the plugin settings describe (files, directory); rebuilt by {@link refreshSettingsSources} when a setting changes. */
    useSettingsSources(factory: () => { signature: string; sources: IFlowDefinitionSource[] }): void {
        this.settingsFactory = factory;
        const current = factory();
        this.settingsSignature = current.signature;
        for (const source of current.sources) this.sync.add(source, 'settings');
    }

    /** Rebuilds the settings-made sources when their settings changed (a no-op when they did not). */
    async refreshSettingsSources(): Promise<void> {
        if (!this.settingsFactory) return;
        const next = this.settingsFactory();
        if (next.signature === this.settingsSignature) return;
        this.settingsSignature = next.signature;
        await this.sync.removeGroup('settings');
        for (const source of next.sources) {
            if (this.started) await this.sync.addLate(source, 'settings').catch((err) => this.options.logger?.warn(`flows: definition source ${source.id}: ${String(err)}`));
            else this.sync.add(source, 'settings');
        }
    }

    private pluginSourceFn?: PluginFlowSourceSource;
    private readonly pluginGroups = new Map<string, Set<string>>();

    /** The sources other plugins share (`flows.definitionSources:<id>`), collected at start and on `server:plugins-changed`. */
    usePluginSources(get: PluginFlowSourceSource): void {
        this.pluginSourceFn = get;
        void this.collectPluginSources(false);
    }

    /** Adds the sources of plugins that came, removes those of plugins that went; a clash or a bad id is logged. */
    async collectPluginSources(late = true): Promise<void> {
        if (!this.pluginSourceFn) return;
        const found = this.pluginSourceFn();
        const present = new Set(found.map((f) => f.plugin));
        for (const [plugin] of [...this.pluginGroups]) {
            if (present.has(plugin)) continue;
            this.pluginGroups.delete(plugin);
            await this.sync.removeGroup(`plugin:${plugin}`);
        }
        for (const { plugin, sources } of found) {
            const have = this.pluginGroups.get(plugin) ?? new Set<string>();
            this.pluginGroups.set(plugin, have);
            for (const source of sources) {
                if (have.has(source.id)) continue;
                try {
                    if (late && this.started) await this.sync.addLate(source, `plugin:${plugin}`);
                    else this.sync.add(source, `plugin:${plugin}`);
                    have.add(source.id);
                } catch (err) {
                    this.options.logger?.warn(`flows: the plugin ${plugin} shares a wrong definition source: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
    }

    // ------------------------------------------------------------ lifecycle

    /** Loads every source; a fault in one with `failOnError` rejects (the plugin then fails to start). */
    async start(): Promise<void> {
        await this.options.store.ready();
        await this.sync.start();
        this.started = true;
        // flows of a source that is no longer configured: disabled and marked missing
        const orphaned = await this.options.service.orphanedSourceFlows((source) => this.sync.has(source));
        const bySource = new Map<string, string[]>();
        for (const o of orphaned) bySource.set(o.originSource, [...(bySource.get(o.originSource) ?? []), o.name]);
        for (const [source, names] of bySource) await this.options.service.markSourceFlowsMissing(source, names);
        this.options.notifications?.()?.resolveMissing(SOURCE_NOTIFICATION_PREFIX, this.sync.errors().map((e) => `${SOURCE_NOTIFICATION_PREFIX}${e.source}`));
    }

    dispose(): void {
        this.sync.dispose();
    }

    // ------------------------------------------------------------ reads

    list(): FlowSourceRow[] {
        return this.sync.list().map((s) => this.row(s));
    }

    private row(s: DefinitionSourceState): FlowSourceRow {
        return { id: s.id, title: s.title, kind: s.kind, mode: s.mode, flows: s.count, ...(s.lastLoadedAt ? { lastLoadedAt: s.lastLoadedAt } : {}), ...(s.error ? { error: s.error } : {}), ...(s.faults ? { faults: s.faults } : {}), reloadable: s.kind !== 'code' };
    }

    titleOf(source: string): string | undefined {
        return this.sync.get(source)?.title;
    }

    attention(): CliAttentionItemInput[] {
        return this.sync.errors().map((e) => ({ id: `${SOURCE_ATTENTION_KIND}:${e.source}`, level: 'error' as const, title: `Flow source "${e.title}" failed to load`, detail: e.message, time: e.at, source: SOURCE_ATTENTION_KIND }));
    }

    /** Reloads a source now: 404 unknown, 409 `not_reloadable` for code, 422 `source_error` when the load fails (the previous flows stay). */
    async reload(id: string): Promise<FlowSourceRow> {
        if (id === CODE_SOURCE) throw new FlowsError(409, 'not_reloadable', 'flows added in code are not reloadable');
        try {
            return this.row(await this.sync.reload(id));
        } catch (err) {
            if (err instanceof DefinitionSourceNotFoundError) throw FlowsError.notFound('source');
            if (err instanceof DefinitionReloadError) throw new FlowsError(422, 'source_error', err.message, undefined, { source: id });
            throw err;
        }
    }

    // ------------------------------------------------------------ errors

    private raise(source: string, message: string, startup: boolean): void {
        const title = this.sync.get(source)?.title ?? source;
        try {
            this.options.notifications?.()?.notify({
                key: `${SOURCE_NOTIFICATION_PREFIX}${source}`,
                kind: SOURCE_ATTENTION_KIND,
                severity: 'error',
                title: `Flow source "${title}" failed to load`.slice(0, 200),
                message: message.slice(0, 2000),
                requiredPermission: 'flows:admin',
                data: { source },
            });
        } catch (err) {
            this.options.logger?.warn(`flows: raising the notification of source ${source}: ${err instanceof Error ? err.message : String(err)}`);
        }
        void Promise.resolve(this.options.publish(SOURCE_ERROR_EVENT, { source, message, startup })).catch(() => undefined);
    }

    // ------------------------------------------------------------ reading and applying

    private async resolve(context: { source: DefinitionSourceState; items: FlowSourceItem[]; ownerOf(key: string): { source: string; detail?: string } | undefined }): Promise<DefinitionResolveResult<SourceFlow>> {
        const { source, items, ownerOf } = context;
        const out: Array<ResolvedDefinition<SourceFlow>> = [];
        // A file that cannot be read or does not validate is that file's fault: the others load
        const faults: DefinitionSourceError[] = [];
        for (const item of items) {
            const mine: Array<ResolvedDefinition<SourceFlow>> = [];
            try {
                const text = item.text ?? (item.definition !== undefined ? JSON.stringify(item.definition) : undefined);
                if (typeof text !== 'string') throw new DefinitionSourceError(item.detail, '', 'the item has neither text nor definition');
                const read = this.options.service.readSourceText(text);
                if (read.errors.length > 0) {
                    const first = read.errors[0];
                    throw new DefinitionSourceError(item.detail, `line ${first.line}, column ${first.column}`, first.message);
                }
                for (const doc of read.flows) {
                    if (source.mode === 'code') await this.checkConflict(source.id, doc.name, item.detail, ownerOf);
                    const description = doc.description ?? '';
                    const hash = sha256(stable({ definition: doc.definition, title: doc.title, description, enabled: doc.enabled ?? null }));
                    mine.push({
                        key: doc.name,
                        hash,
                        detail: item.detail,
                        value: { name: doc.name, title: doc.title, description, ...(doc.enabled !== undefined ? { enabled: doc.enabled } : {}), definition: doc.definition, detail: source.id === CODE_SOURCE ? null : item.detail },
                    });
                }
            } catch (err) {
                if (!(err instanceof DefinitionSourceError)) throw err;
                faults.push(err);
                continue;
            }
            out.push(...mine);
        }
        return { definitions: out, faults };
    }

    /** `duplicate_flow`: another code source, or a flow of the Console, already has the name. */
    private async checkConflict(sourceId: string, name: string, detail: string, ownerOf: (key: string) => { source: string; detail?: string } | undefined): Promise<void> {
        const other = ownerOf(name);
        if (other) throw new DefinitionSourceError(detail, '', `the name "${name}" is also defined by ${other.source === CODE_SOURCE ? 'code' : `source ${other.source}${other.detail ? ` (${other.detail})` : ''}`}`);
        const existing = await this.options.service.findForSource(name);
        if (!existing) return;
        if (existing.origin === 'ui') throw new DefinitionSourceError(detail, '', `the name "${name}" is also used by a flow of the Console`);
        // a code flow another source still owns (it has not loaded yet); one whose source is gone is taken over
        if (existing.originSource && existing.originSource !== sourceId && this.sync.has(existing.originSource) && !existing.missing) {
            throw new DefinitionSourceError(detail, '', `the name "${name}" is also defined by source ${existing.originSource}`);
        }
    }

    private async apply(context: { source: DefinitionSourceState; diff: { all: Array<ResolvedDefinition<SourceFlow>>; added: Array<ResolvedDefinition<SourceFlow>>; changed: Array<ResolvedDefinition<SourceFlow>>; removed: Array<ResolvedDefinition<SourceFlow>> } }): Promise<void> {
        const { source, diff } = context;
        const service = this.options.service;
        if (source.mode === 'code') {
            for (const d of [...diff.added, ...diff.changed]) {
                const f = d.value;
                await service.applySourceFlow({ name: f.name, title: f.title, description: f.description, definition: f.definition, ...(f.enabled !== undefined ? { enabled: f.enabled } : {}), hash: d.hash, source: source.id, detail: f.detail });
            }
            // also flows stored from an earlier run that the source no longer lists (a file deleted while the server was down)
            const listed = new Set(diff.all.map((d) => d.key));
            const gone = (await service.sourceFlowNames(source.id)).filter((name) => !listed.has(name));
            await service.markSourceFlowsMissing(source.id, gone);
            return;
        }
        const seeded = await this.seededNames(source.id);
        let created = 0;
        for (const d of diff.all) {
            if (seeded.has(d.key)) continue;
            const owner = this.sync.ownerOf(d.key);
            if (owner) {
                this.warnOnce(`${source.id}:${d.key}`, `flows: source ${source.id}: "${d.key}" is skipped, it is a code flow (source ${owner.source})`);
                continue;
            }
            const f = d.value;
            if (!(await service.seedFlow({ name: f.name, title: f.title, description: f.description, definition: f.definition, ...(f.enabled !== undefined ? { enabled: f.enabled } : {}), source: source.id, detail: f.detail }))) continue;
            seeded.add(d.key);
            created++;
            await this.persistSeeded();
        }
        if (created) this.options.logger?.info?.(`flows: source ${source.id}: ${created} flow(s) seeded`);
    }

    private warnOnce(key: string, message: string): void {
        if (this.warned.has(key)) return;
        this.warned.add(key);
        this.options.logger?.warn(message);
    }

    // ------------------------------------------------------------ seeded names (`seeded:<source>`)

    private get persistSeededNames(): boolean {
        return !!this.options.stateDir && this.options.store.kind === 'sql';
    }

    private async seededNames(source: string): Promise<Set<string>> {
        if (!this.seeded) {
            this.seeded = new Map();
            if (this.persistSeededNames) {
                try {
                    const parsed = JSON.parse(await fs.readFile(join(this.options.stateDir!, 'seeded.json'), 'utf8')) as Record<string, unknown>;
                    for (const [k, v] of Object.entries(parsed)) if (Array.isArray(v)) this.seeded.set(k.replace(/^seeded:/, ''), new Set(v.filter((x): x is string => typeof x === 'string')));
                } catch {
                    // none yet
                }
            }
        }
        let set = this.seeded.get(source);
        if (!set) this.seeded.set(source, (set = new Set()));
        return set;
    }

    private persistSeeded(): Promise<unknown> {
        if (!this.persistSeededNames || !this.seeded) return Promise.resolve();
        const body: Record<string, string[]> = {};
        for (const [k, v] of this.seeded) body[`seeded:${k}`] = [...v].sort();
        const file = join(this.options.stateDir!, 'seeded.json');
        this.seededWrite = this.seededWrite.then(async () => {
            try {
                await fs.mkdir(dirname(file), { recursive: true });
                await fs.writeFile(file, JSON.stringify(body, null, 2));
            } catch (err) {
                this.options.logger?.warn(`flows: the seeded names could not be kept: ${err instanceof Error ? err.message : String(err)}`);
            }
        });
        return this.seededWrite;
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Built-in sources of flow files

export interface FlowFilesOptions {
    id?: string;
    title?: string;
    mode?: 'code' | 'seed';
    failOnError?: boolean;
    baseDir?: string;
}

/** Flow files by path or glob (`*`, `**`), `*.flow.yaml`, `*.flow.yml` and `*.flow.json`. Watched. */
export function flowFiles(patterns: string[], options: FlowFilesOptions = {}): IFlowDefinitionSource {
    return filesSource(patterns, { ...options, extensions: FLOW_FILE_EXTENSIONS });
}

/** Every flow file of a directory (and its sub-directories with `recursive`). Watched. */
export function flowDirectory(dir: string, options: FlowFilesOptions & { recursive?: boolean } = {}): IFlowDefinitionSource {
    return directorySource(dir, { ...options, extensions: FLOW_FILE_EXTENSIONS });
}

/** The `flows/` folder of an installed package (a package name), or a directory (its `flows/` folder when there is one). */
export function packageFlows(packageOrDir: string, options: FlowFilesOptions & { folder?: string; resolveFrom?: string } = {}): IFlowDefinitionSource {
    const { folder, ...rest } = options;
    return packageSource(packageOrDir, folder ?? 'flows', { ...rest, extensions: FLOW_FILE_EXTENSIONS });
}

/** The sources other plugins share: the services `flows.definitionSources:<pluginId>` (a source, a list, or a function returning either). */
export type PluginFlowSourceSource = () => Array<{ plugin: string; sources: IFlowDefinitionSource[] }>;

export function pluginSourcesFromServices(services: { get<T = unknown>(name: string): T | undefined; names?(prefix: string): string[] }): PluginFlowSourceSource {
    const prefix = 'flows.definitionSources:';
    return () =>
        (services.names?.(prefix) ?? []).flatMap((name) => {
            let value = services.get<IFlowDefinitionSource | IFlowDefinitionSource[] | (() => IFlowDefinitionSource | IFlowDefinitionSource[])>(name);
            if (typeof value === 'function') value = value();
            if (value === undefined || value === null) return [];
            return [{ plugin: name.slice(prefix.length), sources: Array.isArray(value) ? value : [value] }];
        });
}

export { sanitizeSourceId };
