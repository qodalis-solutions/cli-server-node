/**
 * Jobs from files (contract section 17 and 12): `*.job.yaml`, `*.job.yml`, `*.job.json` by path, glob or directory. The
 * loading, diffing, watching and error handling is the shared `DefinitionSourceSync` of the abstractions. A file job is
 * read-only (`origin: file`), follows its file, and keeps the last good version when the file breaks.
 */
import { createHash } from 'crypto';
import {
    DefinitionSourceError,
    type DefinitionResolveResult,
    DefinitionSourceSync,
    directorySource,
    filesSource,
    packageSource,
    type CliAttentionItemInput,
    type CliPluginLogger,
    type DefinitionSource,
    type FileItem,
    type ICliEventBus,
    type ICliNotifications,
    type ResolvedDefinition,
} from '@qodalis/cli-server-abstractions';
import type { JobDefinition } from './model';
import { readJobYaml } from './yaml';
import type { JobDefinitionsService } from './service';

export const JOB_FILE_EXTENSIONS = ['.job.yaml', '.job.yml', '.job.json'] as const;
export const JOB_SOURCE_ATTENTION_KIND = 'jobs.source';
export const JOB_SOURCE_NOTIFICATION_PREFIX = 'jobs:source:';
export const JOB_SOURCE_ERROR_EVENT = 'job:source-error';

export type IJobDefinitionSource = DefinitionSource<FileItem>;

export interface JobFilesOptions {
    id?: string;
    title?: string;
    failOnError?: boolean;
    baseDir?: string;
}

export const jobFiles = (patterns: string[], options: JobFilesOptions = {}): IJobDefinitionSource => filesSource(patterns, { ...options, extensions: JOB_FILE_EXTENSIONS });
export const jobDirectory = (dir: string, options: JobFilesOptions & { recursive?: boolean } = {}): IJobDefinitionSource => directorySource(dir, { ...options, extensions: JOB_FILE_EXTENSIONS });
export const packageJobs = (packageOrDir: string, options: JobFilesOptions & { folder?: string } = {}): IJobDefinitionSource => {
    const { folder, ...rest } = options;
    return packageSource(packageOrDir, folder ?? 'jobs', { ...rest, extensions: JOB_FILE_EXTENSIONS });
};

const stable = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') {
        const o = value as Record<string, unknown>;
        return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
};

export interface JobFileSourcesOptions {
    service: JobDefinitionsService;
    notifications?(): ICliNotifications | undefined;
    eventBus?(): ICliEventBus | undefined;
    logger?: CliPluginLogger;
    clock?(): Date;
    watchDebounceMs?: number;
}

export class JobFileSources {
    private readonly sync: DefinitionSourceSync<FileItem, JobDefinition>;
    private started = false;

    constructor(private readonly options: JobFileSourcesOptions) {
        this.sync = new DefinitionSourceSync<FileItem, JobDefinition>({
            label: 'Jobs',
            logger: options.logger,
            now: options.clock,
            watchDebounceMs: options.watchDebounceMs,
            resolve: (context) => this.resolve(context),
            apply: ({ source, diff }) => {
                for (const d of [...diff.added, ...diff.changed]) options.service.applyFileJob(d.value, { id: source.id, detail: d.detail ?? '' });
                for (const d of diff.removed) options.service.removeFileJob(d.key);
            },
            onError: ({ source, message, startup }) => this.raise(source, message, startup),
            onRecovered: ({ source }) => void options.notifications?.()?.resolve(`${JOB_SOURCE_NOTIFICATION_PREFIX}${source}`),
            onRemoved: ({ removed }) => {
                for (const d of removed) options.service.removeFileJob(d.key);
            },
        });
    }

    add(source: IJobDefinitionSource, group?: string): void {
        if (this.started) throw new Error('definition sources are added before the plugin starts');
        this.sync.add(source, group);
    }

    async addLate(source: IJobDefinitionSource, group?: string): Promise<void> {
        if (this.started) await this.sync.addLate(source, group);
        else this.sync.add(source, group);
    }

    removeGroup(group: string): Promise<void> {
        return this.sync.removeGroup(group);
    }

    /** Loads every source; a fault of one with `failOnError` rejects (the plugin then fails to start). */
    async start(): Promise<void> {
        await this.sync.start();
        this.started = true;
        this.options.notifications?.()?.resolveMissing(JOB_SOURCE_NOTIFICATION_PREFIX, this.sync.errors().map((e) => `${JOB_SOURCE_NOTIFICATION_PREFIX}${e.source}`));
    }

    dispose(): void {
        this.sync.dispose();
    }

    private settingsFactory?: () => { signature: string; sources: IJobDefinitionSource[] };
    private settingsSignature?: string;

    /** The sources the plugin settings describe; rebuilt by {@link refreshSettingsSources} when a setting changes. */
    useSettingsSources(factory: () => { signature: string; sources: IJobDefinitionSource[] }): void {
        this.settingsFactory = factory;
        const current = factory();
        this.settingsSignature = current.signature;
        for (const source of current.sources) this.sync.add(source, 'settings');
    }

    async refreshSettingsSources(): Promise<void> {
        if (!this.settingsFactory) return;
        const next = this.settingsFactory();
        if (next.signature === this.settingsSignature) return;
        this.settingsSignature = next.signature;
        await this.sync.removeGroup('settings');
        for (const source of next.sources) {
            if (this.started) await this.sync.addLate(source, 'settings').catch((err) => this.options.logger?.warn(`jobs: definition source ${source.id}: ${String(err)}`));
            else this.sync.add(source, 'settings');
        }
    }

    list() {
        return this.sync.list();
    }

    /** Reloads one source now (a failing load throws, the previous jobs stay). */
    reload(id: string) {
        return this.sync.reload(id);
    }

    attention(): CliAttentionItemInput[] {
        return this.sync.errors().map((e) => ({ id: `${JOB_SOURCE_ATTENTION_KIND}:${e.source}`, level: 'error' as const, title: `Job source "${e.title}" failed to load`, detail: e.message, time: e.at, source: JOB_SOURCE_ATTENTION_KIND }));
    }

    private raise(source: string, message: string, startup: boolean): void {
        const title = this.sync.get(source)?.title ?? source;
        try {
            this.options.notifications?.()?.notify({
                key: `${JOB_SOURCE_NOTIFICATION_PREFIX}${source}`,
                kind: JOB_SOURCE_ATTENTION_KIND,
                severity: 'error',
                title: `Job source "${title}" failed to load`.slice(0, 200),
                message: message.slice(0, 2000),
                requiredPermission: 'jobs:manage',
                data: { source },
            });
        } catch (err) {
            this.options.logger?.warn(`jobs: raising the notification of source ${source}: ${err instanceof Error ? err.message : String(err)}`);
        }
        void Promise.resolve(this.options.eventBus?.()?.publish(JOB_SOURCE_ERROR_EVENT, { source, message, startup })).catch(() => undefined);
    }

    private async resolve(context: { source: { id: string }; items: FileItem[]; ownerOf(key: string): { source: string; detail?: string } | undefined }): Promise<DefinitionResolveResult<JobDefinition>> {
        const out: Array<ResolvedDefinition<JobDefinition>> = [];
        // A file that cannot be read or does not validate is that file's fault: the others load
        const faults: DefinitionSourceError[] = [];
        for (const item of context.items) {
            const mine: Array<ResolvedDefinition<JobDefinition>> = [];
            try {
                const read = readJobYaml(item.text, this.options.service.fileContext());
                if (read.errors.length > 0) {
                    const first = read.errors[0];
                    throw new DefinitionSourceError(item.detail, `line ${first.line}, column ${first.column}`, first.message);
                }
                for (const job of read.jobs) {
                    const other = context.ownerOf(job.name);
                    if (other) throw new DefinitionSourceError(item.detail, '', `the name "${job.name}" is also defined by source ${other.source}${other.detail ? ` (${other.detail})` : ''}`);
                    if (await this.options.service.hasUiJob(job.name)) throw new DefinitionSourceError(item.detail, '', `the name "${job.name}" is also used by a job of the Console`);
                    mine.push({ key: job.name, hash: createHash('sha256').update(stable(job.definition)).digest('hex'), value: job.definition, detail: item.detail });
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
}
