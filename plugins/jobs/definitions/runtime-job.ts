import {
    CliActionError,
    FlowStepError,
    hasCliPermission,
    renderConfig,
    type ParameterDefinition,
    runCommandAction,
    runHttpAction,
    type CliCaller,
    type CliPluginCommandExecutor,
    type GuardedFetchFn,
    type ICliJob,
    type ICliJobExecutionContext,
    type ICliNotifications,
} from '@qodalis/cli-server-abstractions';
import type { JobDefinition } from './model';

/** The part of the flows service a runtime job uses (the plugin shares the whole service as `flows`). */
export interface JobsFlowsService {
    startRun(idOrName: string, body: { input?: unknown }, caller: FlowsCallerLike, origin?: { kind: 'manual'; checkedAtSave?: true; templatedName?: true }): Promise<{ runId: string }>;
    /** Whether the caller may start the flow by hand (undefined: no such flow). Saving a job of kind flow is checked with it. */
    mayRun?(caller: FlowsCallerLike, idOrName: string): Promise<boolean | undefined>;
    waitForRun(caller: FlowsCallerLike, id: string, options?: { timeoutMs?: number; signal?: AbortSignal; pollMs?: number }): Promise<{ id: string; status: string; error?: { code: string; message: string; nodeId?: string } | null }>;
    cancel(caller: FlowsCallerLike, id: string): Promise<unknown>;
    runStep(type: string, config: Record<string, unknown>, caller: { userId?: string; userName?: string; permissions?: string[] }, options?: { signal?: AbortSignal; idempotencyKey?: string; label?: string; runId?: string }): Promise<{ output: unknown }>;
    matches(expression: string, context: unknown): boolean;
    checkExpression(expression: string): string | undefined;
    stepKind(type: string): { title: string; available: boolean; ports: string[]; requiredPermissions: string[]; configSchema: Record<string, unknown> } | undefined;
    checkStepConfig(type: string, config: Record<string, unknown>): Array<{ field: string; message: string }>;
    stepCatalog(caller: FlowsCallerLike): Array<{ type: string; title: string; group: string; ports: string[]; available: boolean; requiredPermissions: string[]; configSchema: Record<string, unknown> }>;
    list(caller: FlowsCallerLike, query?: Record<string, unknown>): Promise<{ items: Array<{ name: string; title?: string; enabled?: boolean }>; total: number }>;
    /** The secrets a template may read (`{{ secrets.x }}`) and the function that masks them in text. */
    secretScope?(): { secrets: Record<string, unknown>; mask(text: string): string };
}

export interface FlowsCallerLike {
    userId?: string;
    userName?: string;
    can(permission: string): boolean;
    permissions?: string[];
}

export interface RuntimeJobDeps {
    executor(): CliPluginCommandExecutor | undefined;
    flows(): JobsFlowsService | undefined;
    notifications(): ICliNotifications | undefined;
    httpAllowedHosts(): string[];
    fetch?: GuardedFetchFn;
    /** The retry attempt of the execution that is running now (0 for the first), to tell the last attempt. */
    attemptOf?(jobId: string): Promise<number | undefined>;
}

/** The notification of a failing runtime job: `jobs:failed:<name>`. */
export const failedKey = (name: string): string => `jobs:failed:${name}`;

/** The caller a runtime job runs as: `job:<name>` with the definition's permissions. */
export function jobCaller(name: string, permissions: string[]): CliCaller {
    return { userId: `job:${name}`, userName: `job:${name}`, permissions: [...permissions] };
}

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const brief = (value: unknown, max = 500): string => {
    const s = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    return s.length > max ? `${s.slice(0, max)}...` : s;
};

/** A job built from a definition (contract section 17), run by the scheduler as `def:<name>`. */
export class RuntimeJob implements ICliJob {
    /** The event that started the current run (an `on_event` job). */
    lastEvent?: { type: string; id?: string; data?: Record<string, unknown>; timestamp?: string | number; source?: string };

    constructor(
        readonly definition: JobDefinition,
        readonly definitionVersion: number | undefined,
        private readonly deps: RuntimeJobDeps,
        private readonly jobId: string,
    ) {}

    /** The parameters of the definition: a trigger or a test may give values for them. */
    get params(): ParameterDefinition[] | undefined {
        return this.definition.params?.length ? this.definition.params : undefined;
    }

    async executeAsync(context: ICliJobExecutionContext, signal: AbortSignal): Promise<void> {
        const def = this.definition;
        context.properties.kind = def.run.type;
        if (this.definitionVersion !== undefined) context.properties.definitionVersion = this.definitionVersion;
        let event: RuntimeJob['lastEvent'];
        if (this.lastEvent) {
            event = this.lastEvent;
            context.logger.info(`Started by the event ${event.type}`);
            context.properties.event = { type: event.type, ...(event.id ? { id: event.id } : {}) };
            this.lastEvent = undefined;
        }
        try {
            await this.run(context, signal, event);
        } catch (err) {
            if (!signal.aborted) await this.failed(err);
            throw err;
        }
        this.deps.notifications()?.resolve(failedKey(def.name));
    }

    /** The system notification of a run that failed for good (the last retry). */
    private async failed(err: unknown): Promise<void> {
        const def = this.definition;
        if (!def.notifyOnFailure) return;
        const attempt = (await this.deps.attemptOf?.(this.jobId).catch(() => undefined)) ?? 0;
        if (attempt < (def.retry?.times ?? 0)) return;
        notifyFailure(this.deps.notifications(), def, text(err));
    }

    private async run(context: ICliJobExecutionContext, signal: AbortSignal, event?: RuntimeJob['lastEvent']): Promise<void> {
        const def = this.definition;
        const flows0 = this.deps.flows();
        const scope = flows0?.secretScope?.();
        const mask = scope?.mask ?? ((t: string) => t);
        const raw = context.logger;
        const log = {
            info: (m: string) => raw.info(mask(m)),
            error: (m: string) => raw.error(mask(m)),
            warning: (m: string) => raw.warning(mask(m)),
        };
        // Every text of `run` is a template over the job's own values (contract section 7b); without the flows plugin there are no secrets
        const templates = { params: context.params ?? {}, job: { id: this.jobId, name: def.name }, run: { id: context.executionId ?? this.jobId }, ...(event ? { event: { type: event.type, id: event.id, data: event.data ?? {}, timestamp: event.timestamp, source: event.source } } : {}), ...(scope && (def.run.type === 'command' || def.run.type === 'http') ? { secrets: scope.secrets } : {}) };
        const render = <T>(value: T, schema?: Record<string, unknown>): T => {
            try {
                return renderConfig(value, schema, templates) as T;
            } catch (err) {
                throw new Error(`run: ${text(err)}`);
            }
        };
        const { with: withSettings, ...rest } = def.run;
        // The settings of a step type are rendered with its schema, so a `format: expression` field is evaluated, not interpolated
        const run = { ...render(rest, { properties: { commands: { items: { format: 'command' } } } }), ...(withSettings ? { with: render(withSettings, flows0?.stepKind(def.run.type)?.configSchema) } : {}) } as JobDefinition['run'];
        try {
            await this.runKind(run, context, signal, log, mask, flows0, render);
        } catch (err) {
            // The failure is stored and shown: what a secret rendered into never leaves
            if (err instanceof Error && mask(err.message) !== err.message) err.message = mask(err.message);
            throw err;
        }
    }

    private async runKind(
        run: JobDefinition['run'],
        context: ICliJobExecutionContext,
        signal: AbortSignal,
        log: { info(m: string): void; error(m: string): void; warning(m: string): void },
        mask: (t: string) => string,
        flows: JobsFlowsService | undefined,
        render: <T>(value: T, schema?: Record<string, unknown>) => T,
    ): Promise<void> {
        const def = this.definition;
        const caller = jobCaller(def.name, def.permissions ?? []);
        if (run.type === 'command') {
            const executor = this.deps.executor();
            if (!executor) throw new Error('the command executor is not available on this server');
            const failures: string[] = [];
            for (const command of run.commands ?? []) {
                if (signal.aborted) return;
                log.info(`$ ${command}`);
                const result = await runCommandAction({ executor }, { commands: [command] }, caller, signal);
                if (result.text) log.info(result.text);
                if (result.exitCode !== 0) {
                    log.error(`exit code ${result.exitCode}`);
                    failures.push(`${command} (exit code ${result.exitCode})`);
                    if (!run.continueOnError) break;
                }
            }
            if (failures.length) throw new Error(`command failed: ${failures.join('; ')}`);
            return;
        }
        if (run.type === 'http') {
            const method = (run.method ?? 'GET').toUpperCase();
            log.info(`${method} ${run.url}`);
            try {
                const answer = await runHttpAction(
                    { fetch: this.deps.fetch },
                    { method, url: run.url!, headers: run.headers, body: run.body, expectStatus: run.expectStatus, allowedHosts: this.deps.httpAllowedHosts() },
                    signal,
                );
                log.info(`HTTP ${answer.status}`);
            } catch (err) {
                if (err instanceof CliActionError && err.code === 'http_status') log.error(err.message);
                throw err;
            }
            return;
        }
        if (!flows) throw new Error(`the flows plugin is not installed, so this ${run.type === 'flow' ? 'flow' : run.type} job cannot run`);
        if (run.type === 'flow') {
            // The job may follow the run it started: reading it is part of that
            const flowsCaller: FlowsCallerLike = { userId: caller.userId, userName: caller.userName, permissions: [...(caller.permissions ?? []), 'flows:read'], can: (p) => p === 'flows:read' || hasCliPermission(caller.permissions, p) };
            const started = await flows.startRun(run.flow!, run.input === undefined ? {} : { input: run.input }, flowsCaller, { kind: 'manual', checkedAtSave: true, ...(typeof def.run.flow === 'string' && def.run.flow.includes('{{') ? { templatedName: true as const } : {}) });
            log.info(`Started flow run ${started.runId}`);
            context.properties.flowRunId = started.runId;
            if (run.wait === false) return;
            const finished = await flows.waitForRun(flowsCaller, started.runId, { signal, pollMs: 100, timeoutMs: 86_400_000 });
            if (signal.aborted) {
                await flows.cancel(flowsCaller, started.runId).catch(() => undefined);
                log.warning(`Cancelled flow run ${started.runId}`);
                return;
            }
            log.info(`Flow run ${started.runId}: ${finished.status}`);
            if (finished.status !== 'completed') throw new Error(`the flow run ${started.runId} ${finished.status}${finished.error ? `: ${finished.error.message}` : ''}`);
            return;
        }
        try {
            log.info(`${run.type} ${brief(run.with ?? {})}`);
            const result = await flows.runStep(run.type, run.with ?? {}, caller, { signal, label: `job:${def.name}`, runId: context.executionId });
            log.info(`${run.type}: ok${result.output === undefined ? '' : ` ${brief(result.output)}`}`);
        } catch (err) {
            if (err instanceof FlowStepError) throw new Error(`${run.type} failed (${err.code}): ${err.message}`);
            throw err;
        }
    }
}

/** Raises the failure notification of a job (key `jobs:failed:<name>`). */
export function notifyFailure(notifications: ICliNotifications | undefined, def: JobDefinition, message: string): void {
    notifications?.notify({
        key: failedKey(def.name),
        kind: 'jobs.failed',
        severity: 'error',
        title: `Job ${def.title || def.name} failed`.slice(0, 200),
        message: message.slice(0, 2000),
        link: `/jobs/${encodeURIComponent(`def:${def.name}`)}`,
        requiredPermission: 'jobs:read',
        data: { job: def.name },
    });
}
