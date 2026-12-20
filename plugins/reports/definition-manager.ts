/**
 * Runs the report definition sources of a reports service: loads each one (at startup, on a change signal, on demand),
 * validates the set like `addReport`, diffs it against the previous load, applies it by mode (`code`: the source owns the
 * reports; `seed`: new ids are imported once as UI reports), and reports faults (contract 2026-12-20, sections 2, 4 and 5).
 */
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import type { CliAttentionItemInput } from '@qodalis/cli-server-abstractions';
import { DefinitionSourceError } from './definition-sources';
import { ID_PATTERN, ReportError, type IReportDefinitionSource, type ReportDefinition, type ReportDefinitionInput, type ReportDefinitionMode, type ReportDefinitionSourceInfo } from './model';
import type { ReportsStore } from './store';
import { validateDefinition } from './validation';

export const SOURCE_ERROR_EVENT = 'reports:source-error';
/** The attention items are `reports.source:<source id>`. */
export const SOURCE_ATTENTION_KIND = 'reports.source';
export const WATCH_DEBOUNCE_MS = 500;

export interface DefinitionManagerEnv {
    store: ReportsStore;
    logger?: { warn(m: string): void; info?(m: string): void };
    now(): Date;
    /** Where a code report (`addReport`, a plugin) came from (`code`, `plugins`), or undefined when the id is not one. */
    codeOriginOf(id: string): string | undefined;
    publish(event: string, payload: Record<string, unknown>): void;
    stateDir?: string;
    watchDebounceMs?: number;
}

interface Entry {
    source: IReportDefinitionSource;
    kind: string;
    title: string;
    mode: ReportDefinitionMode;
    failOnError: boolean;
    group?: string;
    /** The reports of the last good load (`code` mode: served; `seed` mode: the ones it knows). */
    reports: Map<string, ReportDefinition>;
    lastLoadedAt?: string;
    error?: { message: string; at: string };
    loggedError?: string;
    unwatch?: () => void;
    debounce?: NodeJS.Timeout;
    queue: Promise<unknown>;
    removed?: boolean;
}

const format = (source: string, detail: string, path: string, reason: string) => ['Reports: source ' + source, detail, path, reason].filter(Boolean).join(': ');

export class DefinitionManager {
    private readonly entries = new Map<string, Entry>();
    private started = false;
    private seeded?: Map<string, Set<string>>;
    private seededWrite: Promise<unknown> = Promise.resolve();

    constructor(private readonly env: DefinitionManagerEnv) {}

    // ------------------------------------------------------------ registration

    add(source: IReportDefinitionSource, group?: string): void {
        if (!source || typeof source.id !== 'string' || !ID_PATTERN.test(source.id)) throw new Error('a definition source needs an id matching ^[a-z0-9][a-z0-9._-]{0,63}$');
        if (typeof source.load !== 'function') throw new Error(`the definition source "${source.id}" needs load()`);
        if (source.mode !== undefined && source.mode !== 'code' && source.mode !== 'seed') throw new Error(`the definition source "${source.id}" has an unknown mode "${String(source.mode)}"`);
        if (this.entries.has(source.id) || source.id === 'code' || source.id === 'plugins') throw new Error(`the definition source id "${source.id}" is already taken`);
        this.entries.set(source.id, {
            source,
            kind: source.kind ?? 'custom',
            title: source.title ?? source.id,
            mode: source.mode ?? 'code',
            failOnError: source.failOnError ?? true,
            ...(group ? { group } : {}),
            reports: new Map(),
            queue: Promise.resolve(),
        });
    }

    /** Adds a source after the start: it is loaded now (a failure is reported as a reload failure, it does not throw). */
    async addLate(source: IReportDefinitionSource, group?: string): Promise<void> {
        this.add(source, group);
        const entry = this.entries.get(source.id)!;
        await this.load(entry, false);
        this.watch(entry);
    }

    /** Removes the sources of a group (their code reports go away with them). */
    removeGroup(group: string): void {
        for (const [id, e] of [...this.entries]) {
            if (e.group !== group) continue;
            this.stop(e);
            e.removed = true;
            this.entries.delete(id);
        }
    }

    // ------------------------------------------------------------ lifecycle

    /** Loads every source in the order they were added; throws the first fault of a source with `failOnError`. */
    async start(): Promise<void> {
        for (const entry of [...this.entries.values()]) await this.load(entry, true);
        this.started = true;
        for (const entry of this.entries.values()) this.watch(entry);
    }

    get hasStarted(): boolean {
        return this.started;
    }

    dispose(): void {
        for (const e of this.entries.values()) this.stop(e);
    }

    private stop(e: Entry): void {
        e.unwatch?.();
        e.unwatch = undefined;
        if (e.debounce) clearTimeout(e.debounce);
        e.debounce = undefined;
    }

    private watch(e: Entry): void {
        if (!e.source.watch || e.unwatch || e.removed) return;
        try {
            e.unwatch = e.source.watch(() => {
                if (e.debounce) clearTimeout(e.debounce);
                e.debounce = setTimeout(() => {
                    e.debounce = undefined;
                    void this.load(e, false).catch(() => undefined);
                }, this.env.watchDebounceMs ?? WATCH_DEBOUNCE_MS);
                e.debounce.unref?.();
            });
        } catch (err) {
            this.env.logger?.warn(`reports: source ${e.source.id}: watching failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    // ------------------------------------------------------------ reads

    /** A `code`-mode source's report, with its origin. */
    find(id: string): ReportDefinition | undefined {
        for (const e of this.entries.values()) {
            const d = e.mode === 'code' ? e.reports.get(id) : undefined;
            if (d) return d;
        }
        return undefined;
    }

    codeReports(): ReportDefinition[] {
        const out: ReportDefinition[] = [];
        for (const e of this.entries.values()) if (e.mode === 'code') out.push(...e.reports.values());
        return out;
    }

    /** The ids a `code`-mode source owns, with who owns them (conflict checks). */
    private ownerOf(id: string, except?: Entry): { source: string; detail?: string } | undefined {
        for (const e of this.entries.values()) {
            if (e === except || e.mode !== 'code') continue;
            const d = e.reports.get(id);
            if (d) return { source: e.source.id, detail: d.originDetail };
        }
        return undefined;
    }

    list(counts: { code: number; plugins: number }): Array<ReportDefinitionSourceInfo & { reloadable: boolean }> {
        const builtin = (id: string, kind: string, reports: number) => ({ id, title: id, kind, mode: 'code' as const, reports, reloadable: false });
        return [
            builtin('code', 'code', counts.code),
            builtin('plugins', 'plugins', counts.plugins),
            ...[...this.entries.values()].map((e) => ({
                id: e.source.id,
                title: e.title,
                kind: e.kind,
                mode: e.mode,
                reports: e.reports.size,
                ...(e.lastLoadedAt ? { lastLoadedAt: e.lastLoadedAt } : {}),
                ...(e.error ? { error: e.error.message } : {}),
                reloadable: true,
            })),
        ];
    }

    has(id: string): boolean {
        return this.entries.has(id);
    }

    /** The attention items of the sources that failed to load (cleared by the next good load). */
    attention(): CliAttentionItemInput[] {
        return [...this.entries.values()]
            .filter((e) => e.error)
            .map((e) => ({ id: `${SOURCE_ATTENTION_KIND}:${e.source.id}`, level: 'error' as const, title: `Report source "${e.title}" failed to load`, detail: e.error!.message, time: e.error!.at, source: SOURCE_ATTENTION_KIND }));
    }

    // ------------------------------------------------------------ loading

    /** Reloads one source now. Throws `not_found`; a failing load throws `source_error` (the previous reports stay). */
    async reload(id: string): Promise<ReportDefinitionSourceInfo> {
        const entry = this.entries.get(id);
        if (!entry) throw ReportError.of('not_found', `the definition source "${id}" does not exist`);
        await this.load(entry, false);
        if (entry.error) throw ReportError.of('source_error', entry.error.message, { source: id });
        return this.list({ code: 0, plugins: 0 }).find((s) => s.id === id)!;
    }

    private load(entry: Entry, startup: boolean): Promise<void> {
        const run = entry.queue.then(() => this.loadNow(entry, startup));
        entry.queue = run.catch(() => undefined);
        return run;
    }

    private async loadNow(entry: Entry, startup: boolean): Promise<void> {
        if (entry.removed) return;
        const id = entry.source.id;
        try {
            const inputs = await entry.source.load({ logger: { warn: (m) => this.env.logger?.warn(m), info: (m) => this.env.logger?.info?.(m) }, ...(this.env.stateDir ? { stateDir: this.env.stateDir } : {}) });
            const defs = this.validate(entry, inputs);
            if (entry.mode === 'code') this.applyCode(entry, defs);
            else await this.applySeed(entry, defs);
            entry.error = undefined;
            entry.loggedError = undefined;
            entry.lastLoadedAt = this.env.now().toISOString();
        } catch (err) {
            const message = this.messageOf(id, err);
            if (startup && entry.failOnError) throw new Error(message);
            entry.error = { message, at: this.env.now().toISOString() };
            if (entry.loggedError !== message) {
                entry.loggedError = message;
                this.env.logger?.warn(message);
                this.env.publish(SOURCE_ERROR_EVENT, { source: id, message, startup });
            }
        }
    }

    private messageOf(id: string, err: unknown): string {
        if (err instanceof DefinitionSourceError) return format(id, err.detail, err.path, err.reason);
        if (err instanceof SourceFault) return format(id, err.detail, err.path, err.reason);
        const text = err instanceof Error ? err.message : String(err);
        return text.startsWith('Reports: source ') ? text : format(id, '', '', text);
    }

    /** Validates each definition like `addReport`, checks ids within the source and (code mode) against every other owner. */
    private validate(entry: Entry, inputs: unknown): ReportDefinition[] {
        if (!Array.isArray(inputs)) throw new SourceFault('', '', 'load() must return a list of definitions');
        const out: ReportDefinition[] = [];
        const seen = new Map<string, string | undefined>();
        for (const raw of inputs as Array<ReportDefinitionInput & { originDetail?: string }>) {
            const { originDetail, ...rest } = (raw ?? {}) as ReportDefinitionInput & { originDetail?: string };
            const detail = typeof originDetail === 'string' && originDetail ? originDetail : undefined;
            let def: ReportDefinition;
            try {
                def = validateDefinition({ ...rest, origin: 'code', version: rest.version ?? 1 });
            } catch (err) {
                if (err instanceof ReportError && err.code === 'invalid_definition') throw new SourceFault(detail ?? '', typeof err.extra.path === 'string' ? err.extra.path : '', err.message);
                throw err;
            }
            if (seen.has(def.id)) throw new SourceFault(detail ?? '', 'id', `duplicate id "${def.id}"${seen.get(def.id) ? ` (also in ${seen.get(def.id)})` : ''}`);
            seen.set(def.id, detail);
            out.push({ ...def, origin: 'code', originSource: entry.source.id, originTitle: entry.title, ...(detail ? { originDetail: detail } : {}) });
        }
        if (entry.mode === 'code') {
            for (const d of out) {
                const code = this.env.codeOriginOf(d.id);
                if (code) throw new SourceFault(d.originDetail ?? '', 'id', `the id "${d.id}" is also defined by ${code}`);
                const other = this.ownerOf(d.id, entry);
                if (other) throw new SourceFault(d.originDetail ?? '', 'id', `the id "${d.id}" is also defined by source ${other.source}${other.detail ? ` (${other.detail})` : ''}`);
            }
        }
        return out;
    }

    private applyCode(entry: Entry, defs: ReportDefinition[]): void {
        const next = new Map(defs.map((d) => [d.id, d]));
        let added = 0;
        let changed = 0;
        for (const [id, d] of next) {
            const old = entry.reports.get(id);
            if (!old) added++;
            else if (JSON.stringify(old) !== JSON.stringify(d)) changed++;
        }
        const removed = [...entry.reports.keys()].filter((id) => !next.has(id)).length;
        entry.reports = next;
        if (added || changed || removed) this.env.logger?.info?.(`reports: source ${entry.source.id}: ${added} added, ${changed} changed, ${removed} removed`);
    }

    private async applySeed(entry: Entry, defs: ReportDefinition[]): Promise<void> {
        const id = entry.source.id;
        const seeded = await this.seededIds(id);
        entry.reports = new Map(defs.map((d) => [d.id, d]));
        let created = 0;
        for (const d of defs) {
            if (seeded.has(d.id)) continue;
            const code = this.env.codeOriginOf(d.id) ?? (this.ownerOf(d.id) ? 'a code source' : undefined);
            if (code) {
                this.warnOnce(`${id}:${d.id}`, `reports: source ${id}: "${d.id}" is skipped, it is a code report (${code})`);
                continue;
            }
            if (await this.env.store.getDefinition(d.id)) continue;
            const now = this.env.now().toISOString();
            const saved: ReportDefinition = { ...d, origin: 'ui', version: 1, createdAt: now, updatedAt: now };
            if (!(await this.env.store.saveDefinition(saved))) continue;
            seeded.add(d.id);
            created++;
            await this.persistSeeded();
        }
        if (created) this.env.logger?.info?.(`reports: source ${id}: ${created} report(s) seeded`);
    }

    private readonly warned = new Set<string>();
    private warnOnce(key: string, message: string): void {
        if (this.warned.has(key)) return;
        this.warned.add(key);
        this.env.logger?.warn(message);
    }

    // ------------------------------------------------------------ seeded ids (`seeded:<source>`)

    private get persistSeededIds(): boolean {
        return !!this.env.stateDir && this.env.store.kind === 'database';
    }

    private async seededIds(source: string): Promise<Set<string>> {
        if (!this.seeded) {
            this.seeded = new Map();
            if (this.persistSeededIds) {
                try {
                    const text = await fs.readFile(join(this.env.stateDir!, 'seeded.json'), 'utf8');
                    const parsed = JSON.parse(text) as Record<string, unknown>;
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
        if (!this.persistSeededIds || !this.seeded) return Promise.resolve();
        const body: Record<string, string[]> = {};
        for (const [k, v] of this.seeded) body[`seeded:${k}`] = [...v].sort();
        const file = join(this.env.stateDir!, 'seeded.json');
        this.seededWrite = this.seededWrite.then(async () => {
            try {
                await fs.mkdir(dirname(file), { recursive: true });
                await fs.writeFile(file, JSON.stringify(body, null, 2));
            } catch (err) {
                this.env.logger?.warn(`reports: the seeded ids could not be kept: ${err instanceof Error ? err.message : String(err)}`);
            }
        });
        return this.seededWrite;
    }
}

/** A fault found by the manager itself (validation, conflicts), formatted like the sources' own. */
class SourceFault extends Error {
    constructor(
        readonly detail: string,
        readonly path: string,
        readonly reason: string,
    ) {
        super(reason);
    }
}
