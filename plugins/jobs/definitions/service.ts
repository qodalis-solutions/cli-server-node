/**
 * Jobs defined at runtime (contract section 17): the definitions of the Console, API, terminal and files, kept in a
 * store, registered on the scheduler as `def:<name>` and run by {@link RuntimeJob}.
 */
import {
    PagingError,
    ParameterValuesError,
    checkParameterValues,
    QD_SECRET_REFERENCE_REFUSAL,
    hasQdPermission,
    parseTemplate,
    secretNameRead,
    qdEventPatternMatches,
    eventGroupDeclaration,
    eventTriggers,
    triggerRequirement,
    checkEventTrigger,
    pagingOf,
    type QdNormalizedDeclaration,
    type QdEvent,
    type AuditEntry,
    type QdPluginLogger,
    type IQdEventBus,
    type PageRequest,
    type QdEventSubscriberDraft,
} from '@qodalis/server-abstractions';
import { QdJobExecutionContext } from '../qd-job-execution-context';
import { JobError, type QdJobScheduler, type JobDto } from '../qd-job-scheduler';
import { parseInterval } from '../interval-parser';
import { JobDefinitionError } from './errors';
import {
    DEFAULT_TIMEOUT,
    canonicalizeJob,
    hasErrors,
    jobIdOf,
    kindOf,
    nameOfJobId,
    validateJob,
    type JobDefinition,
    type JobFlowsPort,
    type JobIssue,
    type JobOrigin,
    type JobValidationContext,
} from './model';
import { jobKinds, jobYamlSchema, type JobKindInfo } from './schema';
import { RuntimeJob, notifyFailure, type RuntimeJobDeps } from './runtime-job';
import type { IQdJobDefinitionStore, JobDefinitionRecord, JobDefinitionVersionRecord } from './store';
import { readJobYaml, writeJobYaml } from './yaml';

/** A value as text with its keys in order (two values with the same content give the same text). */
function stableText(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value as object)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${stableText((value as Record<string, unknown>)[k])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/** Who is calling: a signed-in user with their permissions, or the system (files, code). */
export interface JobsCaller {
    userId?: string;
    userName?: string;
    /** The caller's groups and API token, when known: the rules of the vault judge a person by them. */
    groups?: string[];
    tokenId?: string;
    can(permission: string): boolean;
    permissions?: string[];
}

export const SYSTEM_JOBS_CALLER: JobsCaller = { userId: 'system', userName: 'system', can: () => true };

export const JobsPermissions = { read: 'jobs:read', manage: 'jobs:manage', edit: 'jobs:edit' } as const;

/** A runtime job as the API answers it. */
export interface JobDefinitionView {
    id: string;
    name: string;
    origin: 'ui' | 'file';
    kind: string;
    revision: number;
    enabled: boolean;
    definitionVersion?: number;
    definition: JobDefinition;
    originSource?: string;
    originDetail?: string;
}

export interface JobDefinitionsOptions {
    scheduler: QdJobScheduler;
    store: IQdJobDefinitionStore;
    deps: Omit<RuntimeJobDeps, 'attemptOf'>;
    eventBus(): IQdEventBus | undefined;
    /** The event catalog: a type that never triggers (or is for one user only) starts no `on_event` job. */
    events?(): { find(type: string): QdNormalizedDeclaration | undefined } | undefined;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    logger?: QdPluginLogger;
    clock?: () => Date;
    /** Whether the caller may use the named secret (the rules of the vault, in their own view): a job that newly reads one they may not use is refused. */
    secretUse?(caller: JobsCaller, name: string): boolean;
}

interface Registered {
    job: RuntimeJob;
    origin: 'ui' | 'file';
    revision: number;
    originSource?: string;
    originDetail?: string;
}

const MAX_DEFINITION_BYTES = 64 * 1024;
const MAX_YAML_BYTES = 256 * 1024;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export class JobDefinitionsService {
    private readonly runtimes = new Map<string, Registered>();
    private unsubscribe?: () => void;
    private subscribedTo?: IQdEventBus;
    private disposed = false;

    constructor(private readonly options: JobDefinitionsOptions) {
        options.scheduler.setDtoDecorator((dto) => this.decorate(dto));
    }

    // ------------------------------------------------------------------ helpers

    private now(): string {
        return (this.options.clock ?? (() => new Date()))().toISOString();
    }

    private require(caller: JobsCaller, permission: string): void {
        if (!caller.can(permission)) throw JobDefinitionError.forbidden(permission);
    }

    private actor(caller: JobsCaller): string {
        return caller.userName ?? caller.userId ?? 'system';
    }

    private async audit(event: string, caller: JobsCaller, name: string, details: string, properties?: Record<string, unknown>): Promise<void> {
        if (!this.options.audit) return;
        try {
            const username = this.actor(caller);
            await this.options.audit({ event, username, actor: username, target: `job:${name}`, details, ...(properties ? { properties } : {}) });
        } catch (err) {
            this.options.logger?.warn(`jobs: audit failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private async publish(type: string, data: Record<string, unknown>): Promise<void> {
        try {
            await this.options.eventBus()?.publish(type, data);
        } catch {
            // an event nobody hears is not a failure
        }
    }

    private paging(query: Record<string, unknown>): PageRequest {
        try {
            return pagingOf(query);
        } catch (err) {
            if (err instanceof PagingError) throw JobDefinitionError.invalidField(err.field, err.message);
            throw err;
        }
    }

    /** What validation may ask of the flows plugin, now (it may mount after this plugin). */
    private context(deferFlows = false): JobValidationContext {
        const flows = this.options.deps.flows();
        return { flows: flows as JobFlowsPort | undefined, deferFlows };
    }

    /** The definition of a request: an object of a sane size, canonical. */
    private definitionOf(raw: unknown): JobDefinition {
        if (!isObject(raw)) throw JobDefinitionError.invalidField('definition', 'definition must be an object (name, run, ...)');
        if (Buffer.byteLength(JSON.stringify(raw)) > MAX_DEFINITION_BYTES) throw JobDefinitionError.invalidField('definition', `a job definition is at most ${MAX_DEFINITION_BYTES / 1024} KB`);
        return canonicalizeJob(raw);
    }

    /** Throws 400 `flows_required` or `invalid_definition` for the errors of a definition. */
    private check(definition: JobDefinition, context = this.context()): JobIssue[] {
        const issues = validateJob(definition, context);
        const flowsNeeded = issues.find((i) => i.code === 'flows_required');
        if (flowsNeeded) throw JobDefinitionError.flowsRequired(flowsNeeded.message);
        if (hasErrors(issues)) throw JobDefinitionError.invalidDefinition(issues.filter((i) => i.severity === 'error'));
        return issues.filter((i) => i.severity !== 'error');
    }

    /** A user may not save a job that can do more than they can (files and code are trusted). */
    private async checkEscalation(caller: JobsCaller, definition: JobDefinition, before?: JobDefinition): Promise<void> {
        this.checkSecretUse(caller, definition, before);
        const lacking = (definition.permissions ?? []).filter((p) => !caller.can(p));
        if (lacking.length) throw JobDefinitionError.permissionEscalation(lacking);
        // A job of kind flow starts its flow without checking the flow's runners at run time: the saver must be one of them
        const flow = definition.run.type === 'flow' ? definition.run.flow : undefined;
        if (typeof flow === 'string' && flow && !flow.includes('{{') && (await this.options.deps.flows()?.mayRun?.(caller, flow)) === false) throw JobDefinitionError.runnerEscalation(flow);
    }

    /** The secrets the templates of a job's `run` read. */
    private secretsRead(definition: JobDefinition): Set<string> {
        const names = new Set<string>();
        const walk = (value: unknown): void => {
            if (typeof value === 'string') {
                if (!value.includes('{{')) return;
                try {
                    for (const part of parseTemplate(value).parts) {
                        const name = 'node' in part ? secretNameRead(part.node) : undefined;
                        if (name !== undefined) names.add(name);
                    }
                } catch {
                    // an unparseable text is reported by validation
                }
            } else if (Array.isArray(value)) value.forEach(walk);
            else if (value && typeof value === 'object') Object.values(value).forEach(walk);
        };
        walk(definition.run);
        return names;
    }

    /**
     * A person who saves a job may only keep a read of a secret they may not use themselves (the rules of the vault) where it was: every input of the run
     * (all of `run`, which holds the templates) unchanged. A new, edited, moved or copied read is judged like a new one, by the rules whether or not the
     * secret exists. One message for every refusal.
     */
    private checkSecretUse(caller: JobsCaller, definition: JobDefinition, before?: JobDefinition): void {
        const may = this.options.secretUse;
        if (!may || caller === SYSTEM_JOBS_CALLER) return;
        const refused = [...this.secretsRead(definition)].filter((name) => !may(caller, name));
        if (refused.length === 0) return;
        if (before && stableText(before.run) === stableText(definition.run)) return;
        throw JobDefinitionError.invalidField('definition', `${QD_SECRET_REFERENCE_REFUSAL}: ${refused[0]}`);
    }

    // ------------------------------------------------------------------ scheduler registration

    private schedulerOptions(def: JobDefinition) {
        return {
            id: jobIdOf(def.name),
            name: def.name,
            description: def.description ?? def.title ?? def.name,
            ...(def.group ? { group: def.group } : {}),
            tags: def.tags ?? [],
            ...(def.schedule ? { schedule: def.schedule, ...(def.timeZone ? { timeZone: def.timeZone } : {}) } : {}),
            ...(def.interval ? { interval: def.interval } : {}),
            enabled: def.enabled !== false,
            maxRetries: def.retry?.times ?? 0,
            ...(def.retry?.delay ? { retryDelay: def.retry.delay } : {}),
            ...(def.retry?.strategy ? { retryStrategy: def.retry.strategy } : {}),
            timeout: def.timeout ?? DEFAULT_TIMEOUT,
            overlapPolicy: def.overlap ?? 'skip',
        };
    }

    private runtimeDeps(): RuntimeJobDeps {
        const scheduler = this.options.scheduler;
        return {
            ...this.options.deps,
            attemptOf: async (jobId) => {
                const id = scheduler.getRegistration(jobId)?.currentExecutionId;
                return id ? (await scheduler.storage.getExecution(id))?.retryAttempt : undefined;
            },
        };
    }

    /** (Re)registers a job on the scheduler; its history stays (it is kept by job id). */
    private register(def: JobDefinition, origin: 'ui' | 'file', revision: number, version: number | undefined, source?: { id: string; detail: string }): void {
        const id = jobIdOf(def.name);
        this.options.scheduler.unregister(id);
        const job = new RuntimeJob(clone(def), version, this.runtimeDeps(), id);
        this.options.scheduler.register(job, this.schedulerOptions(def));
        this.runtimes.set(def.name, { job, origin, revision, ...(source ? { originSource: source.id, originDetail: source.detail } : {}) });
    }

    private unregister(name: string): void {
        this.options.scheduler.unregister(jobIdOf(name));
        this.runtimes.delete(name);
        this.options.deps.notifications()?.resolve(`jobs:failed:${name}`);
    }

    private decorate(dto: JobDto): JobDto {
        const registered = dto.id.startsWith('def:') ? this.runtimes.get(nameOfJobId(dto.id)) : undefined;
        if (!registered) return dto;
        return { ...dto, origin: registered.origin, kind: kindOf(registered.job.definition), ...(registered.job.definitionVersion !== undefined ? { definitionVersion: registered.job.definitionVersion } : {}) };
    }

    // ------------------------------------------------------------------ lifecycle

    /** Loads the stored definitions and registers their jobs. */
    async start(): Promise<void> {
        await this.options.store.ready();
        for (const record of await this.options.store.list()) {
            if (this.disposed) return;
            try {
                this.register(record.definition, 'ui', record.revision, record.version);
            } catch (err) {
                this.options.logger?.warn(`jobs: the definition ${record.name} could not be registered: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }

    /** Subscribes the `on_event` jobs to the server's event bus (once per bus). */
    setEventBus(bus: IQdEventBus | undefined): void {
        if (!bus || this.subscribedTo === bus) return;
        this.stopListening();
        this.subscribedTo = bus;
        try {
            this.unsubscribe = bus.subscribe('*', (event) => this.onEvent(event), { group: 'jobs.events', source: '@qodalis/server-plugin-jobs', maxAttempts: 5, ...eventGroupDeclaration('jobs.events') });
        } catch (err) {
            // A second jobs plugin on one bus: the first one acts for the group
            this.options.logger?.warn(`jobs: on_event jobs are not subscribed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** Tells the events subscribers service what an event did to a job (contract 27.1); set by the plugin once it has the handle. */
    count?: (jobId: string, outcome: 'started' | 'failed') => void;

    /** What the group `jobs.events` does, for `GET /events/subscribers`: one entry per enabled job with an event trigger (read on every request). */
    eventSubscribers(): QdEventSubscriberDraft[] {
        const out: QdEventSubscriberDraft[] = [];
        for (const [name, registered] of this.runtimes) {
            const def = registered.job.definition;
            if (!def.onEvent || def.enabled === false) continue;
            const id = jobIdOf(name);
            out.push({ kind: 'job', pattern: def.onEvent, id, title: def.title || name, link: `/jobs/${encodeURIComponent(id)}`, readPermission: JobsPermissions.read });
        }
        return out;
    }

    private stopListening(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }

    dispose(): void {
        this.disposed = true;
        this.stopListening();
    }

    /** Starts skipped for lack of a permission (counted, each job and type warned once). */
    skipped = 0;
    private readonly warnedSkips = new Set<string>();
    private readonly eventStarts = new Map<string, Promise<void>>();

    /**
     * The handler of the group `jobs.events` (contract 21.4): returns when the jobs the event starts were handed to the scheduler, and throws when the
     * scheduler fails, so the event is delivered again. A job that cannot start for what it is (already running, gone, bad input) is not a failure.
     * After a crash between a job's start and the acknowledgement the job may start twice.
     */
    private async onEvent(event: QdEvent): Promise<void> {
        let failure: unknown;
        const data = event.data;
        if (event.type === 'job:timed_out' && typeof data.jobId === 'string' && data.jobId.startsWith('def:')) {
            const def = this.runtimes.get(nameOfJobId(data.jobId))?.job.definition;
            if (def?.notifyOnFailure) notifyFailure(this.options.deps.notifications(), def, `the run exceeded its time limit (${def.timeout ?? DEFAULT_TIMEOUT})`);
        }
        const declared = this.options.events?.()?.find(event.type);
        const triggerable = !declared || (eventTriggers(declared) && triggerRequirement(declared).ok);
        for (const [name, registered] of this.runtimes) {
            const def = registered.job.definition;
            const id = jobIdOf(name);
            // contract 3A.1: `triggers: false` types and user-only types start nothing
            if (!triggerable) break;
            if (!def.onEvent || def.enabled === false || !qdEventPatternMatches(event.type, def.onEvent)) continue;
            // a job does not start itself through its own events
            if (data.jobId === id) continue;
            // a permission-scoped type (an internal one: events:admin) starts only a job that holds the permission
            const refused = checkEventTrigger(declared, (p) => hasQdPermission(def.permissions ?? [], p));
            if (refused) {
                this.skipped++;
                if (!this.warnedSkips.has(`${name}:${event.type}`)) {
                    this.warnedSkips.add(`${name}:${event.type}`);
                    this.options.logger?.warn(`jobs: ${name} is not started by ${event.type}: ${refused.message}`);
                }
                continue;
            }
            if (this.options.scheduler.getRegistration(id)?.status !== 'active') continue;
            if (def.filter) {
                const flows = this.options.deps.flows();
                if (!flows) {
                    this.options.logger?.warn(`jobs: ${name} has a filter and the flows plugin is not installed: the event ${event.type} is ignored`);
                    continue;
                }
                try {
                    if (!flows.matches(def.filter, { event: event.type, data: event.data, id: event.id, timestamp: event.timestamp, source: event.source })) continue;
                } catch (err) {
                    this.options.logger?.warn(`jobs: the filter of ${name} failed on ${event.type}: ${err instanceof Error ? err.message : String(err)}`);
                    continue;
                }
            }
            // The event reaches its own run: starts for one job are taken one at a time, each waits until its run took the event
            const previous = this.eventStarts.get(id) ?? Promise.resolve();
            const mine = previous.then(async () => {
                registered.job.lastEvent = { type: event.type, ...(event.id ? { id: event.id } : {}), data: event.data, timestamp: event.timestamp, source: event.source };
                try {
                    await this.options.scheduler.triggerAsync(id);
                    this.count?.(id, 'started');
                    for (let i = 0; i < 200 && registered.job.lastEvent !== undefined; i++) await new Promise((r) => setTimeout(r, 10));
                } catch (err) {
                    if (err instanceof JobError && err.statusCode < 500) this.options.logger?.debug?.(`jobs: ${name} was not started by ${event.type}: ${err.message}`);
                    else {
                        failure ??= err;
                        this.count?.(id, 'failed');
                    }
                } finally {
                    registered.job.lastEvent = undefined;
                }
            });
            this.eventStarts.set(id, mine);
            await mine;
        }
        if (failure !== undefined) throw failure;
    }

    // ------------------------------------------------------------------ views

    private viewOf(record: JobDefinitionRecord): JobDefinitionView {
        return { id: jobIdOf(record.name), name: record.name, origin: 'ui', kind: kindOf(record.definition), revision: record.revision, enabled: record.definition.enabled !== false, definitionVersion: record.version, definition: record.definition };
    }

    private fileView(name: string, registered: Registered): JobDefinitionView {
        const def = registered.job.definition;
        return { id: jobIdOf(name), name, origin: 'file', kind: kindOf(def), revision: registered.revision, enabled: def.enabled !== false, definition: def, ...(registered.originSource ? { originSource: registered.originSource } : {}), ...(registered.originDetail ? { originDetail: registered.originDetail } : {}) };
    }

    /** A runtime job by id (`def:<name>`) or name: from the store, or a file job. */
    private async find(idOrName: string): Promise<{ view: JobDefinitionView; record?: JobDefinitionRecord }> {
        const name = nameOfJobId(idOrName);
        const file = this.runtimes.get(name);
        if (file?.origin === 'file') return { view: this.fileView(name, file) };
        const record = await this.options.store.get(name);
        if (record) return { view: this.viewOf(record), record };
        // a job of code with that id: it exists, it is not a runtime job
        if (this.options.scheduler.get(idOrName)) throw JobDefinitionError.codeJob();
        throw JobDefinitionError.notFound();
    }

    // ------------------------------------------------------------------ reads

    async list(caller: JobsCaller, query: Record<string, unknown> = {}): Promise<{ items: Array<Record<string, unknown>>; total: number }> {
        this.require(caller, JobsPermissions.read);
        const paging = this.paging(query);
        const q = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
        const origin = typeof query.origin === 'string' && query.origin ? query.origin : undefined;
        const all: JobDefinitionView[] = [...(await this.options.store.list()).map((r) => this.viewOf(r))];
        for (const [name, registered] of this.runtimes) if (registered.origin === 'file') all.push(this.fileView(name, registered));
        const rows = all
            .filter((v) => !origin || v.origin === origin)
            .filter((v) => !q || [v.name, v.definition.title, v.definition.description, v.definition.group].some((t) => typeof t === 'string' && t.toLowerCase().includes(q)))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const items = rows.slice(paging.skip, paging.skip + paging.size).map((v) => ({
            id: v.id,
            name: v.name,
            ...(v.definition.title ? { title: v.definition.title } : {}),
            ...(v.definition.description ? { description: v.definition.description } : {}),
            enabled: v.enabled,
            origin: v.origin,
            kind: v.kind,
            revision: v.revision,
            ...(v.definitionVersion !== undefined ? { definitionVersion: v.definitionVersion } : {}),
            ...(v.definition.group ? { group: v.definition.group } : {}),
            ...(v.originSource ? { originSource: v.originSource } : {}),
            ...(v.originDetail ? { originDetail: v.originDetail } : {}),
        }));
        return { items, total: rows.length };
    }

    async get(caller: JobsCaller, idOrName: string): Promise<JobDefinitionView> {
        this.require(caller, JobsPermissions.read);
        return (await this.find(idOrName)).view;
    }

    async versions(caller: JobsCaller, idOrName: string, query: Record<string, unknown> = {}) {
        this.require(caller, JobsPermissions.read);
        const paging = this.paging(query);
        const { view, record } = await this.find(idOrName);
        if (!record) return { items: [], total: 0 };
        const page = await this.options.store.listVersions(view.name, paging);
        return { items: page.items.map((v) => ({ version: v.version, savedAt: v.savedAt, savedBy: v.savedBy ?? undefined, ...(v.note ? { note: v.note } : {}) })), total: page.total };
    }

    async version(caller: JobsCaller, idOrName: string, version: number) {
        this.require(caller, JobsPermissions.read);
        const { view, record } = await this.find(idOrName);
        const found = record && Number.isInteger(version) ? await this.options.store.getVersion(view.name, version) : undefined;
        if (!found) throw JobDefinitionError.notFound('version');
        return { version: found.version, savedAt: found.savedAt, savedBy: found.savedBy ?? undefined, ...(found.note ? { note: found.note } : {}), definition: found.definition };
    }

    // ------------------------------------------------------------------ writes

    private async save(caller: JobsCaller, definition: JobDefinition, existing: JobDefinitionRecord | undefined, note: string | null): Promise<JobDefinitionRecord> {
        const now = this.now();
        const by = this.actor(caller);
        const version = (existing?.version ?? 0) + 1;
        const record: JobDefinitionRecord = {
            name: definition.name,
            definition,
            revision: (existing?.revision ?? 0) + 1,
            version,
            createdAt: existing?.createdAt ?? now,
            createdBy: existing?.createdBy ?? by,
            updatedAt: now,
            updatedBy: by,
        };
        const versionRecord: JobDefinitionVersionRecord = { name: definition.name, version, definition: clone(definition), savedAt: now, savedBy: by, note };
        const ok = existing ? await this.options.store.update(record, existing.revision, versionRecord) : await this.options.store.insert(record, versionRecord);
        if (!ok) {
            if (!existing) throw JobDefinitionError.nameTaken(definition.name);
            throw JobDefinitionError.conflict((await this.options.store.get(definition.name))?.revision ?? existing.revision);
        }
        this.register(definition, 'ui', record.revision, record.version);
        return record;
    }

    async create(caller: JobsCaller, body: { definition?: unknown }): Promise<JobDefinitionView> {
        this.require(caller, JobsPermissions.edit);
        const definition = this.definitionOf(body.definition);
        this.check(definition);
        await this.checkEscalation(caller, definition);
        if (this.runtimes.get(definition.name)?.origin === 'file') throw JobDefinitionError.nameTaken(definition.name);
        const record = await this.save(caller, definition, undefined, null);
        await this.audit('jobs.definition.create', caller, record.name, `Created job ${record.name}`, { kind: kindOf(definition) });
        await this.publish('job:created', { jobId: jobIdOf(record.name), name: record.name, kind: kindOf(definition) });
        return this.viewOf(record);
    }

    async update(caller: JobsCaller, idOrName: string, body: { definition?: unknown; expectedRevision?: unknown }): Promise<JobDefinitionView> {
        this.require(caller, JobsPermissions.edit);
        if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) throw JobDefinitionError.invalidField('expectedRevision', 'expectedRevision must be the revision you loaded');
        const { view, record } = await this.find(idOrName);
        if (!record) throw JobDefinitionError.codeJob();
        const definition = this.definitionOf(body.definition);
        if (definition.name !== record.name) throw JobDefinitionError.invalidField('name', 'a job cannot be renamed: duplicate it under the new name');
        if (record.revision !== body.expectedRevision) throw JobDefinitionError.conflict(record.revision);
        this.check(definition);
        await this.checkEscalation(caller, definition, record.definition);
        const saved = await this.save(caller, definition, record, null);
        await this.audit('jobs.definition.update', caller, saved.name, `Updated job ${saved.name} (version ${saved.version})`, { version: saved.version });
        await this.publish('job:updated', { jobId: view.id, name: saved.name, version: saved.version });
        return this.viewOf(saved);
    }

    /**
     * What a save of `raw` checks before it writes, as `create` (a new name) or `update` (an existing runtime job; `expectedRevision` is checked when
     * given): the permission, the definition, the permissions the saver must hold, a free name. The canonical definition, the warnings and the job as
     * it is saved now (none for a new one). Writes nothing.
     */
    async checkSave(caller: JobsCaller, raw: unknown, expectedRevision?: number): Promise<{ definition: JobDefinition; warnings: JobIssue[]; current?: JobDefinition }> {
        this.require(caller, JobsPermissions.edit);
        const definition = this.definitionOf(raw);
        let found: { view: JobDefinitionView; record?: JobDefinitionRecord } | undefined;
        try {
            found = await this.find(definition.name);
        } catch (err) {
            if (!(err instanceof JobDefinitionError && err.code === 'not_found')) throw err;
        }
        if (!found) {
            const warnings = this.check(definition);
            await this.checkEscalation(caller, definition);
            return { definition, warnings };
        }
        if (!found.record) throw JobDefinitionError.codeJob();
        if (expectedRevision !== undefined && found.record.revision !== expectedRevision) throw JobDefinitionError.conflict(found.record.revision);
        const warnings = this.check(definition);
        await this.checkEscalation(caller, definition, found.record.definition);
        return { definition, warnings, current: found.record.definition };
    }

    async remove(caller: JobsCaller, idOrName: string): Promise<void> {
        this.require(caller, JobsPermissions.edit);
        const { view, record } = await this.find(idOrName);
        if (!record) throw JobDefinitionError.codeJob();
        await this.options.store.remove(record.name);
        this.unregister(record.name);
        await this.audit('jobs.definition.delete', caller, record.name, `Deleted job ${record.name}`);
        await this.publish('job:deleted', { jobId: view.id, name: record.name });
    }

    async restore(caller: JobsCaller, idOrName: string, version: number): Promise<JobDefinitionView> {
        this.require(caller, JobsPermissions.edit);
        const { record } = await this.find(idOrName);
        if (!record) throw JobDefinitionError.codeJob();
        const found = Number.isInteger(version) ? await this.options.store.getVersion(record.name, version) : undefined;
        if (!found) throw JobDefinitionError.notFound('version');
        const definition = canonicalizeJob(clone(found.definition));
        this.check(definition);
        await this.checkEscalation(caller, definition);
        const saved = await this.save(caller, definition, record, `Restored version ${version}`);
        await this.audit('jobs.definition.restore', caller, saved.name, `Restored version ${version} of job ${saved.name} as version ${saved.version}`, { restored: version, version: saved.version });
        await this.publish('job:updated', { jobId: jobIdOf(saved.name), name: saved.name, version: saved.version });
        return this.viewOf(saved);
    }

    /** The values of a trigger or test checked against the job's `params` (defaults applied): 400 `invalid_input` with the field. */
    private checkParams(definition: JobDefinition, given: unknown): Record<string, unknown> {
        if (given !== undefined && (given === null || typeof given !== 'object' || Array.isArray(given))) throw JobDefinitionError.invalidInput('params', 'params must be an object');
        try {
            return checkParameterValues(definition.params, given);
        } catch (err) {
            if (err instanceof ParameterValuesError) throw JobDefinitionError.invalidInput(err.field, err.message);
            throw err;
        }
    }

    /**
     * Runs the job now, outside its schedule and its history, as itself (`job:<name>`, its permissions), and answers the
     * finished run with its log. Ends at the job's timeout (`timed_out`). Retries and the overlap policy do not apply.
     */
    async test(caller: JobsCaller, idOrName: string, body: { params?: unknown } = {}): Promise<{ status: string; duration: number; error?: string; logs: Array<{ timestamp: string; level: string; message: string }> }> {
        this.require(caller, JobsPermissions.manage);
        const { view } = await this.find(idOrName);
        const definition = view.definition;
        const job = new RuntimeJob(clone(definition), view.definitionVersion, { ...this.options.deps, notifications: () => undefined }, view.id);
        const params = this.checkParams(definition, body.params);
        const context = new QdJobExecutionContext(params);
        if (Object.keys(params).length) context.properties.params = params;
        const controller = new AbortController();
        const limit = parseInterval(definition.timeout ?? DEFAULT_TIMEOUT) ?? 300_000;
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, limit);
        timer.unref?.();
        const started = Date.now();
        let status = 'completed';
        let error: string | undefined;
        try {
            await job.executeAsync(context, controller.signal);
            if (controller.signal.aborted) status = timedOut ? 'timed_out' : 'cancelled';
        } catch (err) {
            if (controller.signal.aborted) status = timedOut ? 'timed_out' : 'cancelled';
            else {
                status = 'failed';
                error = err instanceof Error ? err.message : String(err);
            }
        } finally {
            clearTimeout(timer);
        }
        if (status === 'timed_out') error = `the run exceeded its time limit (${definition.timeout ?? DEFAULT_TIMEOUT})`;
        const duration = Date.now() - started;
        await this.audit('jobs.definition.test', caller, view.name, `Test run of job ${view.name}: ${status}`, { status, duration });
        return { status, duration, ...(error ? { error } : {}), logs: context.logEntries.map((l) => ({ timestamp: l.timestamp, level: l.level, message: l.message })) };
    }

    // ------------------------------------------------------------------ YAML

    private readText(yaml: unknown, deferFlows = false) {
        if (typeof yaml !== 'string') throw JobDefinitionError.invalidField('yaml', 'yaml must be text');
        return readJobYaml(yaml, this.context(deferFlows));
    }

    /** The reader's result for a text: the jobs it gives and the problems with line and column. Writes nothing. */
    async yamlCheck(caller: JobsCaller, body: { yaml?: unknown }) {
        this.require(caller, JobsPermissions.read);
        const read = this.readText(body.yaml);
        return { jobs: read.jobs.map((j) => ({ name: j.name, definition: j.definition, line: j.line, issues: j.issues })), errors: read.errors };
    }

    /** YAML text of stored jobs (`ids`, by id or name) or of one definition in the body. */
    async toYaml(caller: JobsCaller, body: { ids?: unknown; definition?: unknown }): Promise<{ yaml: string }> {
        this.require(caller, JobsPermissions.read);
        if (body.ids !== undefined) {
            if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.some((id) => typeof id !== 'string')) throw JobDefinitionError.invalidField('ids', 'ids must be a list of job ids or names');
            const definitions: JobDefinition[] = [];
            for (const id of body.ids as string[]) definitions.push((await this.find(id)).view.definition);
            return { yaml: writeJobYaml(definitions) };
        }
        return { yaml: writeJobYaml([this.definitionOf(body.definition)]) };
    }

    /** Imports every job of a text, or none: all are read and checked first; an existing runtime job needs `overwrite`. */
    async importYaml(caller: JobsCaller, body: { yaml?: unknown; overwrite?: unknown }): Promise<{ definitions: JobDefinitionView[] }> {
        this.require(caller, JobsPermissions.edit);
        if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean') throw JobDefinitionError.invalidField('overwrite', 'overwrite must be true or false');
        if (typeof body.yaml === 'string' && Buffer.byteLength(body.yaml) > MAX_YAML_BYTES) throw new JobDefinitionError(413, 'too_large', `a text is at most ${MAX_YAML_BYTES / 1024} KB`);
        const read = this.readText(body.yaml);
        const flowsNeeded = read.errors.find((e) => e.code === 'flows_required');
        if (flowsNeeded) throw JobDefinitionError.flowsRequired(flowsNeeded.message);
        if (read.errors.length > 0) throw JobDefinitionError.invalidYaml(read.errors);
        if (read.jobs.length === 0) throw JobDefinitionError.invalidField('yaml', 'the text holds no job');
        const existing = new Map<string, JobDefinitionRecord>();
        const seen = new Set<string>();
        for (const job of read.jobs) {
            if (seen.has(job.name)) throw JobDefinitionError.nameTaken(job.name);
            seen.add(job.name);
            await this.checkEscalation(caller, job.definition);
            if (this.runtimes.get(job.name)?.origin === 'file') throw JobDefinitionError.codeJob();
            const found = await this.options.store.get(job.name);
            if (found) {
                if (body.overwrite !== true) throw JobDefinitionError.nameTaken(job.name);
                existing.set(job.name, found);
            }
        }
        const out: JobDefinitionView[] = [];
        for (const job of read.jobs) {
            const before = existing.get(job.name);
            const saved = await this.save(caller, job.definition, before, 'Imported from YAML');
            await this.audit('jobs.definition.import', caller, saved.name, `${before ? 'Replaced' : 'Imported'} job ${saved.name} from YAML`, { overwrite: !!before });
            await this.publish(before ? 'job:updated' : 'job:created', { jobId: jobIdOf(saved.name), name: saved.name, kind: kindOf(saved.definition) });
            out.push(this.viewOf(saved));
        }
        return { definitions: out };
    }

    // ------------------------------------------------------------------ schema

    /** The kinds a job may run on this server (`GET /schema`'s `kinds`). */
    kinds(): JobKindInfo[] {
        const flows = this.options.deps.flows();
        const steps = flows ? flows.stepCatalog({ can: () => true }) : [];
        return jobKinds(!!flows, steps);
    }

    schema(caller: JobsCaller): Record<string, unknown> & { kinds: JobKindInfo[] } {
        this.require(caller, JobsPermissions.read);
        const kinds = this.kinds();
        return { ...jobYamlSchema(kinds), kinds };
    }

    // ------------------------------------------------------------------ files

    /** The job names of runtime jobs from the Console (a file may not take them). */
    async hasUiJob(name: string): Promise<boolean> {
        return !!(await this.options.store.get(name));
    }

    /** Context for validating a file job: what needs the flows plugin is not reported while it has not mounted. */
    fileContext(): JobValidationContext {
        return this.context(true);
    }

    /** Creates or replaces the job of a file (trusted: no escalation check). */
    applyFileJob(definition: JobDefinition, source: { id: string; detail: string }): void {
        this.register(definition, 'file', 1, undefined, source);
    }

    /** A file that is gone: the job is unregistered, its history stays. */
    removeFileJob(name: string): void {
        if (this.runtimes.get(name)?.origin === 'file') this.unregister(name);
    }
}
