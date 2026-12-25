/**
 * Definition sources: the shared machinery that lets a plugin (flows, later jobs) get its definitions from code, files, a
 * directory or a package, keep them in step with the source, and report faults (contract
 * 2026-12-20-report-definition-sources-design.md sections 2 to 5 and 9, written without any knowledge of what a definition is).
 *
 * - {@link DefinitionSource}: `load()` returns the whole set each time; `watch()` optionally signals a change.
 * - {@link DefinitionSourceSync}: loads a source atomically, resolves its items into keyed definitions, diffs them against the
 *   previous load (added, changed, removed by key and content hash), debounces change signals (500 ms), keeps the previous set
 *   when a reload fails, tracks the state of each source and enforces `failOnError` at startup.
 * - File helpers: {@link filesSource}, {@link directorySource} and {@link packageSource} read text files by extension.
 */
import { promises as fs, watch as fsWatch, type FSWatcher } from 'fs';
import { createRequire } from 'module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';

export type DefinitionMode = 'code' | 'seed';

export const WATCH_DEBOUNCE_MS = 500;
/** `^[a-z0-9][a-z0-9._-]{0,63}$` */
export const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface DefinitionLoadContext {
    signal?: AbortSignal;
    logger: { warn(message: string): void; info?(message: string): void };
    stateDir?: string;
}

/** A source of definitions: the whole set on every `load`. `TItem` is what the plugin reads from it (text, an object, ...). */
export interface DefinitionSource<TItem = unknown> {
    /** `^[a-z0-9][a-z0-9._-]{0,63}$`, unique per server. */
    id: string;
    title?: string;
    mode?: DefinitionMode;
    /** `files`, `directory`, `embedded`, `custom`, ... (shown by the API). */
    kind?: string;
    /** Whether a failing load at startup stops the server (default true). */
    failOnError?: boolean;
    load(ctx: DefinitionLoadContext): Promise<TItem[]>;
    /** Calls `onChange` when the content may have changed; returns the unsubscribe. */
    watch?(onChange: () => void): () => void;
}

/** A fault in a source's content: `detail` names the file or key, `path` is inside the definition. */
export class DefinitionSourceError extends Error {
    constructor(
        readonly detail: string,
        readonly path: string,
        readonly reason: string,
    ) {
        super([detail, path, reason].filter(Boolean).join(': '));
        this.name = 'DefinitionSourceError';
    }
}

/** What a source looks like from outside. */
/** A faulty item of a source: `item` is the file (or package entry), `message` says what is wrong with it. */
export interface DefinitionSourceFault {
    item: string;
    message: string;
}

export interface DefinitionSourceState {
    id: string;
    title: string;
    kind: string;
    mode: DefinitionMode;
    /** Definitions of the last good load. */
    count: number;
    lastLoadedAt?: string;
    /** The last load's fault: a failed load, or the first faulty item (with the count of the others). */
    error?: string;
    /** The faulty items of the last load (`item` is the file, `message` names it too); their other items loaded. */
    faults?: DefinitionSourceFault[];
    reloadable: true;
}

/** A definition resolved from an item: `key` is its identity (a flow name), `hash` its content. */
export interface ResolvedDefinition<T> {
    key: string;
    hash: string;
    value: T;
    detail?: string;
}

/**
 * What `resolve` answers: the definitions, or the definitions and the faults of items that could not be read. A fault is that item's
 * own: the other items load, the item's previous definitions (same `detail`) stay, and the source reports the fault.
 */
export type DefinitionResolveResult<T> = Array<ResolvedDefinition<T>> | { definitions: Array<ResolvedDefinition<T>>; faults: DefinitionSourceError[] };

export interface DefinitionDiff<T> {
    /** Every definition of the load. */
    all: Array<ResolvedDefinition<T>>;
    added: Array<ResolvedDefinition<T>>;
    changed: Array<ResolvedDefinition<T>>;
    /** The ones of the previous load that are no longer there. */
    removed: Array<ResolvedDefinition<T>>;
    unchanged: number;
}

export interface DefinitionSourceSyncOptions<TItem, T> {
    /** The prefix of messages: `Flows` gives `Flows: source <id>: <detail>: <path>: <reason>`. */
    label: string;
    /**
     * Turns a source's items into keyed definitions: validate, parse, hash. Throw {@link DefinitionSourceError} for a fault
     * in an item. `ownerOf(key)` says which other `code` source owns a key (for conflicts).
     */
    resolve(context: { source: DefinitionSourceState; items: TItem[]; ownerOf(key: string): { source: string; detail?: string } | undefined }): DefinitionResolveResult<T> | Promise<DefinitionResolveResult<T>>;
    /** Applies a good load. Throwing makes it a failed load: the previous set stays. */
    apply(context: { source: DefinitionSourceState; diff: DefinitionDiff<T>; startup: boolean }): void | Promise<void>;
    /** A new distinct fault (once per message). */
    onError?(event: { source: string; message: string; startup: boolean }): void;
    /** The first good load after a fault. */
    onRecovered?(event: { source: string }): void;
    /** A source was removed (its definitions are gone with it). */
    onRemoved?(event: { source: string; removed: Array<ResolvedDefinition<T>> }): void | Promise<void>;
    logger?: { warn(message: string): void; info?(message: string): void };
    now?(): Date;
    stateDir?: string;
    watchDebounceMs?: number;
    /** Ids no source may take (`code`). */
    reservedIds?: readonly string[];
}

interface Entry<TItem, T> {
    source: DefinitionSource<TItem>;
    kind: string;
    title: string;
    mode: DefinitionMode;
    failOnError: boolean;
    group?: string;
    set: Map<string, ResolvedDefinition<T>>;
    lastLoadedAt?: string;
    error?: { message: string; at: string };
    faults?: DefinitionSourceFault[];
    unwatch?: () => void;
    debounce?: NodeJS.Timeout;
    queue: Promise<unknown>;
    removed?: boolean;
}

/** A failed reload, answered by {@link DefinitionSourceSync.reload}. */
export class DefinitionReloadError extends Error {
    constructor(
        message: string,
        readonly source: string,
    ) {
        super(message);
        this.name = 'DefinitionReloadError';
    }
}

export class DefinitionSourceNotFoundError extends Error {
    constructor(readonly source: string) {
        super(`the definition source "${source}" does not exist`);
        this.name = 'DefinitionSourceNotFoundError';
    }
}

const formatMessage = (label: string, source: string, detail: string, path: string, reason: string): string => [`${label}: source ${source}`, detail, path, reason].filter(Boolean).join(': ');

export class DefinitionSourceSync<TItem, T> {
    private readonly entries = new Map<string, Entry<TItem, T>>();
    private started = false;
    /** The first loads of `start()`: a watcher-triggered or manual load waits for them, so which source owns a key is decided by the order the sources were added, not by timing. */
    private firstLoads: Promise<void> = Promise.resolve();
    private firstPending = false;
    private readonly loggedErrors = new Map<string, string>();

    constructor(private readonly options: DefinitionSourceSyncOptions<TItem, T>) {}

    private now(): string {
        return (this.options.now?.() ?? new Date()).toISOString();
    }

    // ------------------------------------------------------------ registration

    add(source: DefinitionSource<TItem>, group?: string): void {
        if (!source || typeof source.id !== 'string' || !SOURCE_ID_PATTERN.test(source.id)) throw new Error('a definition source needs an id matching ^[a-z0-9][a-z0-9._-]{0,63}$');
        if (typeof source.load !== 'function') throw new Error(`the definition source "${source.id}" needs load()`);
        if (source.mode !== undefined && source.mode !== 'code' && source.mode !== 'seed') throw new Error(`the definition source "${source.id}" has an unknown mode "${String(source.mode)}"`);
        if (this.entries.has(source.id) || (this.options.reservedIds ?? []).includes(source.id)) throw new Error(`the definition source id "${source.id}" is already taken`);
        this.entries.set(source.id, {
            source,
            kind: source.kind ?? 'custom',
            title: source.title ?? source.id,
            mode: source.mode ?? 'code',
            failOnError: source.failOnError ?? true,
            ...(group ? { group } : {}),
            set: new Map(),
            queue: Promise.resolve(),
        });
    }

    /** Adds a source after the start: loaded at once with reload semantics (a failure is reported, it does not throw). */
    async addLate(source: DefinitionSource<TItem>, group?: string): Promise<void> {
        this.add(source, group);
        const entry = this.entries.get(source.id)!;
        // Armed before the first load: a change signalled during it schedules one more load after it
        this.watch(entry);
        await this.load(entry, false);
    }

    /** Removes the sources of a group; `onRemoved` hears what they held. */
    async removeGroup(group: string): Promise<void> {
        for (const [id, e] of [...this.entries]) {
            if (e.group !== group) continue;
            this.stop(e);
            e.removed = true;
            this.entries.delete(id);
            this.loggedErrors.delete(id);
            await this.options.onRemoved?.({ source: id, removed: [...e.set.values()] });
        }
    }

    // ------------------------------------------------------------ lifecycle

    /** Loads every source in the order added; throws the first fault of a source with `failOnError`. */
    async start(): Promise<void> {
        // The watchers are armed before the first load: a file edited between the load and a later arming would never be seen
        // until the next edit. A signal that arrives during the load is debounced into one more load queued after it.
        for (const entry of this.entries.values()) this.watch(entry);
        this.firstPending = true;
        const first = (async () => {
            try {
                for (const entry of [...this.entries.values()]) await this.load(entry, true);
            } finally {
                this.firstPending = false;
            }
        })();
        this.firstLoads = first.catch(() => undefined);
        try {
            await first;
        } catch (err) {
            this.dispose();
            throw err;
        }
        this.started = true;
    }

    get hasStarted(): boolean {
        return this.started;
    }

    dispose(): void {
        for (const e of this.entries.values()) this.stop(e);
    }

    private stop(e: Entry<TItem, T>): void {
        e.unwatch?.();
        e.unwatch = undefined;
        if (e.debounce) clearTimeout(e.debounce);
        e.debounce = undefined;
    }

    private watch(e: Entry<TItem, T>): void {
        if (!e.source.watch || e.unwatch || e.removed) return;
        try {
            e.unwatch = e.source.watch(() => {
                if (e.debounce) clearTimeout(e.debounce);
                e.debounce = setTimeout(() => {
                    e.debounce = undefined;
                    void this.load(e, false).catch(() => undefined);
                }, this.options.watchDebounceMs ?? WATCH_DEBOUNCE_MS);
                e.debounce.unref?.();
            });
        } catch (err) {
            this.options.logger?.warn(`${this.options.label}: source ${e.source.id}: watching failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    // ------------------------------------------------------------ reads

    private state(e: Entry<TItem, T>): DefinitionSourceState {
        return { id: e.source.id, title: e.title, kind: e.kind, mode: e.mode, count: e.set.size, ...(e.lastLoadedAt ? { lastLoadedAt: e.lastLoadedAt } : {}), ...(e.error ? { error: e.error.message } : {}), ...(e.faults ? { faults: e.faults } : {}), reloadable: true };
    }

    list(): DefinitionSourceState[] {
        return [...this.entries.values()].map((e) => this.state(e));
    }

    get(id: string): DefinitionSourceState | undefined {
        const e = this.entries.get(id);
        return e ? this.state(e) : undefined;
    }

    has(id: string): boolean {
        return this.entries.has(id);
    }

    /** The definitions of the last good load of a source. */
    definitionsOf(id: string): Array<ResolvedDefinition<T>> {
        return [...(this.entries.get(id)?.set.values() ?? [])];
    }

    /** Sources that failed their last load, with the time of the fault. */
    errors(): Array<{ source: string; title: string; message: string; at: string }> {
        return [...this.entries.values()].filter((e) => e.error).map((e) => ({ source: e.source.id, title: e.title, message: e.error!.message, at: e.error!.at }));
    }

    /** Which `code` source holds a key, optionally ignoring one source. */
    ownerOf(key: string, except?: string): { source: string; detail?: string } | undefined {
        for (const e of this.entries.values()) {
            if (e.source.id === except || e.mode !== 'code') continue;
            const d = e.set.get(key);
            if (d) return { source: e.source.id, ...(d.detail ? { detail: d.detail } : {}) };
        }
        return undefined;
    }

    // ------------------------------------------------------------ loading

    /** Reloads one source now. A failing load throws {@link DefinitionReloadError} (the previous set stays). */
    async reload(id: string): Promise<DefinitionSourceState> {
        const entry = this.entries.get(id);
        if (!entry) throw new DefinitionSourceNotFoundError(id);
        await this.load(entry, false);
        if (entry.error) throw new DefinitionReloadError(entry.error.message, id);
        return this.state(entry);
    }

    private load(entry: Entry<TItem, T>, startup: boolean): Promise<void> {
        // A watcher or manual load that comes while `start()` is still loading waits for it (it does not join the source's queue before)
        if (!startup && this.firstPending) return this.firstLoads.then(() => this.load(entry, false));
        const run = entry.queue.then(() => this.loadNow(entry, startup));
        entry.queue = run.catch(() => undefined);
        return run;
    }

    private async loadNow(entry: Entry<TItem, T>, startup: boolean): Promise<void> {
        if (entry.removed) return;
        const id = entry.source.id;
        try {
            const items = await entry.source.load({ logger: { warn: (m) => this.options.logger?.warn(m), info: (m) => this.options.logger?.info?.(m) }, ...(this.options.stateDir ? { stateDir: this.options.stateDir } : {}) });
            if (!Array.isArray(items)) throw new DefinitionSourceError('', '', 'load() must return a list');
            const state = this.state(entry);
            const outcome = await this.options.resolve({ source: state, items, ownerOf: (key) => this.ownerOf(key, id) });
            const lenient = !Array.isArray(outcome);
            const faults: DefinitionSourceError[] = lenient ? [...outcome.faults] : [];
            const seen = new Map<string, string | undefined>();
            const resolved: Array<ResolvedDefinition<T>> = [];
            for (const d of lenient ? outcome.definitions : outcome) {
                if (seen.has(d.key)) {
                    const fault = new DefinitionSourceError(d.detail ?? '', '', `duplicate "${d.key}"${seen.get(d.key) ? ` (also in ${seen.get(d.key)})` : ''}`);
                    if (!lenient) throw fault;
                    faults.push(fault);
                    continue;
                }
                seen.set(d.key, d.detail);
                resolved.push(d);
            }
            // A faulty item keeps what it defined at the last good load
            const faulty = new Set(faults.map((f) => f.detail).filter(Boolean));
            for (const old of entry.set.values()) {
                if (old.detail && faulty.has(old.detail) && !seen.has(old.key)) {
                    seen.set(old.key, old.detail);
                    resolved.push(old);
                }
            }
            const diff = this.diff(entry, resolved);
            await this.options.apply({ source: this.state(entry), diff, startup });
            entry.set = new Map(resolved.map((d) => [d.key, d]));
            entry.lastLoadedAt = this.now();
            const hadError = !!entry.error;
            const messages = faults.map((f) => this.messageOf(id, f));
            entry.faults = faults.length ? faults.map((f, i) => ({ item: f.detail, message: messages[i] })) : undefined;
            entry.error = messages.length ? { message: messages.length === 1 ? messages[0] : `${messages[0]} (and ${messages.length - 1} more faulty ${messages.length === 2 ? 'item' : 'items'})`, at: this.now() } : undefined;
            if (entry.error) this.reportFault(id, entry.error.message, startup);
            else this.loggedErrors.delete(id);
            if (diff.added.length || diff.changed.length || diff.removed.length) this.options.logger?.info?.(`${this.options.label}: source ${id}: ${diff.added.length} added, ${diff.changed.length} changed, ${diff.removed.length} removed`);
            if (hadError && !entry.error) this.options.onRecovered?.({ source: id });
        } catch (err) {
            const message = this.messageOf(id, err);
            if (startup && entry.failOnError) throw new Error(message);
            entry.error = { message, at: this.now() };
            entry.faults = undefined;
            this.reportFault(id, message, startup);
        }
    }

    /** A new distinct fault is logged and announced once. */
    private reportFault(id: string, message: string, startup: boolean): void {
        if (this.loggedErrors.get(id) === message) return;
        this.loggedErrors.set(id, message);
        this.options.logger?.warn(message);
        this.options.onError?.({ source: id, message, startup });
    }

    private diff(entry: Entry<TItem, T>, resolved: Array<ResolvedDefinition<T>>): DefinitionDiff<T> {
        const next = new Map(resolved.map((d) => [d.key, d]));
        const added: Array<ResolvedDefinition<T>> = [];
        const changed: Array<ResolvedDefinition<T>> = [];
        let unchanged = 0;
        for (const d of resolved) {
            const old = entry.set.get(d.key);
            if (!old) added.push(d);
            else if (old.hash !== d.hash) changed.push(d);
            else unchanged++;
        }
        const removed = [...entry.set.values()].filter((d) => !next.has(d.key));
        return { all: resolved, added, changed, removed, unchanged };
    }

    private messageOf(id: string, err: unknown): string {
        const label = this.options.label;
        if (err instanceof DefinitionSourceError) return formatMessage(label, id, err.detail, err.path, err.reason);
        const text = err instanceof Error ? err.message : String(err);
        return text.startsWith(`${label}: source `) ? text : formatMessage(label, id, '', '', text);
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// File helpers

/** `^[a-z0-9][a-z0-9._-]{0,63}$` out of any text (`@scope/pkg` is `scope-pkg`). */
export function sanitizeSourceId(text: string): string {
    const id = text.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64);
    return SOURCE_ID_PATTERN.test(id) ? id : 'source';
}

/** A text file read by a file source: its text (BOM removed) and its path relative to the base directory. */
export interface FileItem {
    text: string;
    detail: string;
}

export interface FileSourceOptions {
    id?: string;
    title?: string;
    mode?: DefinitionMode;
    failOnError?: boolean;
    /** File name endings read (case-insensitive), e.g. `['.flow.yaml', '.flow.json']`. */
    extensions: readonly string[];
    /** Relative patterns resolve from here (default: the current working directory). */
    baseDir?: string;
}

const posix = (p: string) => p.split(sep).join('/');
const GLOB = /[*?]/;

/** A path pattern (`*`, `**`, `?`) as a regular expression over `/`-separated paths. */
export function globRegExp(pattern: string): RegExp {
    let re = '';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*') {
            if (pattern[i + 1] === '*') {
                if (pattern[i + 2] === '/') {
                    re += '(?:.*/)?';
                    i += 2;
                } else {
                    re += '.*';
                    i += 1;
                }
            } else re += '[^/]*';
        } else if (c === '?') re += '[^/]';
        else re += c.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
    }
    return new RegExp(`^${re}$`);
}

async function walk(dir: string, maxDepth: number, out: string[], depth = 0): Promise<void> {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
            if (depth < maxDepth) await walk(full, maxDepth, out, depth + 1);
        } else if (e.isFile()) out.push(full);
    }
}

function staticRoot(absolute: string): string {
    const segments = posix(absolute).split('/');
    const at = segments.findIndex((s) => GLOB.test(s));
    return at < 0 ? dirname(absolute) : segments.slice(0, at).join('/') || '/';
}

const hasExtension = (file: string, extensions: readonly string[]): boolean => extensions.some((x) => file.toLowerCase().endsWith(x.toLowerCase()));

/** The files a pattern names with one of the extensions, absolute and sorted. A path without wildcards must exist; a pattern that matches nothing is fine. */
async function expandPattern(pattern: string, baseDir: string, extensions: readonly string[]): Promise<string[]> {
    const absolute = posix(isAbsolute(pattern) ? resolve(pattern) : resolve(baseDir, pattern));
    if (!GLOB.test(pattern)) {
        let stat;
        try {
            stat = await fs.stat(absolute);
        } catch {
            throw new DefinitionSourceError(pattern, '', 'file not found');
        }
        if (stat.isDirectory()) throw new DefinitionSourceError(pattern, '', 'is a directory (use a directory source, or a pattern like dir/*)');
        return hasExtension(absolute, extensions) ? [absolute] : [];
    }
    const root = staticRoot(absolute);
    const rest = absolute.slice(root.length).split('/').filter(Boolean);
    const files: string[] = [];
    await walk(root, absolute.includes('**') ? Number.POSITIVE_INFINITY : rest.length - 1, files);
    const re = globRegExp(absolute);
    return files.map(posix).filter((f) => re.test(f) && hasExtension(f, extensions)).sort();
}

async function readFiles(files: string[], baseDir: string): Promise<FileItem[]> {
    const out: FileItem[] = [];
    for (const file of files) {
        const rel = posix(relative(baseDir, file));
        const detail = rel.startsWith('../') ? file : rel;
        let text: string;
        try {
            text = await fs.readFile(file, 'utf8');
        } catch (err) {
            throw new DefinitionSourceError(detail, '', `cannot be read: ${err instanceof Error ? err.message : String(err)}`);
        }
        out.push({ text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, detail });
    }
    return out;
}

/** Watches directories (recursively where the platform allows it); every event calls `onChange`. */
function watchDirectories(roots: Array<{ dir: string; recursive: boolean }>, onChange: () => void): () => void {
    const watchers: FSWatcher[] = [];
    for (const r of roots) {
        const attempt = (recursive: boolean) => {
            const w = fsWatch(r.dir, { recursive, persistent: false }, () => onChange());
            w.on('error', () => undefined);
            watchers.push(w);
        };
        try {
            attempt(r.recursive);
        } catch {
            try {
                attempt(false);
            } catch {
                // a directory that does not exist (yet) cannot be watched
            }
        }
    }
    return () => {
        for (const w of watchers) w.close();
    };
}

function head(options: FileSourceOptions, id: string, title: string, kind: string): Pick<DefinitionSource, 'id' | 'title' | 'mode' | 'kind' | 'failOnError'> {
    return { id: options.id ?? id, title: options.title ?? title, kind, ...(options.mode ? { mode: options.mode } : {}), ...(options.failOnError !== undefined ? { failOnError: options.failOnError } : {}) };
}

/** Text files by path or glob (`*`, `**`, `?`) relative to `baseDir`. Watched for changes. */
export function filesSource(patterns: string[], options: FileSourceOptions): DefinitionSource<FileItem> {
    const baseDir = resolve(options.baseDir ?? process.cwd());
    const list = patterns.map((p) => p.trim()).filter(Boolean);
    return {
        ...head(options, 'files', 'files', 'files'),
        async load() {
            const files = new Set<string>();
            for (const pattern of list) for (const f of await expandPattern(pattern, baseDir, options.extensions)) files.add(f);
            return readFiles([...files].sort(), baseDir);
        },
        watch(onChange) {
            const roots = new Map<string, boolean>();
            for (const pattern of list) {
                const absolute = posix(isAbsolute(pattern) ? resolve(pattern) : resolve(baseDir, pattern));
                const root = GLOB.test(pattern) ? staticRoot(absolute) : dirname(absolute);
                const deeper = GLOB.test(pattern) && absolute.slice(root.length).split('/').filter(Boolean).length > 1;
                roots.set(root, (roots.get(root) ?? false) || deeper);
            }
            return watchDirectories([...roots].map(([dir, recursive]) => ({ dir, recursive })), onChange);
        },
    };
}

export interface DirectorySourceOptions extends FileSourceOptions {
    /** Also read the sub-directories (default false). */
    recursive?: boolean;
}

/** Every file of a directory with one of the extensions (and its sub-directories with `recursive`); `detail` is relative to the directory. Watched. */
export function directorySource(dir: string, options: DirectorySourceOptions): DefinitionSource<FileItem> {
    const baseDir = resolve(options.baseDir ?? process.cwd());
    const root = resolve(baseDir, dir);
    return {
        ...head(options, 'directory', 'directory', 'directory'),
        async load() {
            try {
                if (!(await fs.stat(root)).isDirectory()) throw new Error('not a directory');
            } catch {
                throw new DefinitionSourceError(dir, '', 'directory not found');
            }
            const files: string[] = [];
            await walk(root, options.recursive ? Number.POSITIVE_INFINITY : 0, files);
            return readFiles(files.map(posix).filter((f) => hasExtension(f, options.extensions)).sort(), root);
        },
        watch: (onChange) => watchDirectories([{ dir: root, recursive: !!options.recursive }], onChange),
    };
}

export interface PackageSourceOptions extends FileSourceOptions {
    /** Where a package name is resolved from (default the current working directory). */
    resolveFrom?: string;
}

/**
 * The `folder` of an installed package (a package name), or a directory (its `folder` sub-folder when there is one,
 * else itself). Never watched.
 */
export function packageSource(packageOrDir: string, folder: string, options: PackageSourceOptions): DefinitionSource<FileItem> {
    const isPath = isAbsolute(packageOrDir) || packageOrDir.startsWith('.');
    const label = isPath ? basename(resolve(packageOrDir)) : packageOrDir;
    return {
        ...head(options, `embedded.${sanitizeSourceId(label)}`, label, 'embedded'),
        async load() {
            let dir: string;
            if (isPath) {
                dir = resolve(packageOrDir);
                try {
                    if ((await fs.stat(join(dir, folder))).isDirectory()) dir = join(dir, folder);
                } catch {
                    // the directory itself holds the definitions
                }
            } else {
                let manifest: string;
                try {
                    manifest = createRequire(join(resolve(options.resolveFrom ?? process.cwd()), 'noop.js')).resolve(`${packageOrDir}/package.json`);
                } catch {
                    throw new DefinitionSourceError(packageOrDir, '', 'the package is not installed');
                }
                dir = join(dirname(manifest), folder);
            }
            try {
                if (!(await fs.stat(dir)).isDirectory()) throw new Error('not a directory');
            } catch {
                throw new DefinitionSourceError(packageOrDir, '', `the folder "${folder}" does not exist`);
            }
            const files: string[] = [];
            await walk(dir, Number.POSITIVE_INFINITY, files);
            return readFiles(files.map(posix).filter((f) => hasExtension(f, options.extensions)).sort(), dir);
        },
    };
}
