import { FlowStepError, type CliPluginLogger, type FlowContext, type FlowStepContext, type FlowStepEvents, type FlowStepResult, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { cliEventBusWithSource, markFlowCaller } from '@qodalis/cli-server-abstractions';
import { CompiledCache, compileDefinition, type CompiledGraph, type CompiledNode } from './compile';
import { TRIGGER_NODE_ID } from './model';
import { SecretMasker, type FlowSecretResolver } from './secrets';
import { checkRenderedConfig } from './steps/check-config';
import type { FlowStepRegistry } from './steps/registry';
import { missingPermissions } from '@qodalis/cli-server-abstractions';
import { describeWait } from './waiting';
import { DEBUG_PAUSE_MS, evaluationsOf, newTrace, sealTrace, MAX_TRACE_VARS_BYTES } from './trace';
import type { FlowRunError, FlowRunRecord, FlowRunState, FlowRunStatus, FlowRunStepRecord, FlowRunToken, FlowsStore, FlowWaitKind, FlowDebugState, FlowStepTrace } from './store';

/** Timers the engine uses (tests drive them with a fake clock). */
export interface FlowTimer {
    set(callback: () => void, ms: number): unknown;
    clear(handle: unknown): void;
}

export const REAL_TIMER: FlowTimer = {
    set: (callback, ms) => {
        const handle = setTimeout(callback, ms);
        handle.unref?.();
        return handle;
    },
    clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export type FlowStepExecutor = (ctx: FlowStepContext) => Promise<FlowStepResult>;

export const LEASE_MS = 60_000;
export const LEASE_RENEW_MS = 20_000;
/** How often the worker looks for a cancel of the run while a step executes. */
export const CANCEL_POLL_MS = 2_000;
/** The default of the setting `maxRunSteps`: the steps one run may enter (loops count each pass). */
export const MAX_STEPS = 10_000;
export const DEFAULT_MAX_RUN_DAYS = 30;
export const MAX_ROW_BYTES = 256 * 1024;
export const ROW_PREVIEW_CHARS = 4096;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_STATE_BYTES = 4 * 1024 * 1024;
export const MAX_RETRY_DELAY_MS = 3_600_000;
/** Failures a retry cannot change. */
const NEVER_RETRIED = new Set(['config_error', 'permission_denied', 'step_unavailable']);

export interface FlowEngineOptions {
    store: FlowsStore;
    registry: FlowStepRegistry;
    compiled: CompiledCache;
    clock: () => Date;
    eventBus: ICliEventBus;
    logger?: CliPluginLogger;
    settings: { maxRunSeconds: number; maxRunDays?: number; maxRunSteps?: number; workerIntervalMs?: number };
    /**
     * A run ended: told only for runs that can have something to clean up (a graph with a task or subflow step, or a run
     * another run started), so a plain flow costs nothing here.
     */
    /**
     * Everything a run's end owes others: closing its tasks, cancelling its children, telling its parent. Awaited before the final save and
     * idempotent, so a crash in between repeats it when the run is claimed again; a failure stops the end (the run is retried).
     */
    onRunEnd?: (run: FlowRunRecord, flags: { task: boolean; subflow: boolean; eventWait: boolean }) => Promise<void> | void;
    /** The event waits of a step that parks on events (`FlowStepContext.events`): the flows plugin's `EventWaiters.eventsFor`. */
    /** True when a guard of another plugin may hide the data of this flow's runs (events of its runs then carry no error texts). */
    restricts?: (flow: { id: string; name: string }) => Promise<boolean> | boolean;
    eventWaits?: (visit: { runId: string; nodeId: string; visit: number; stepType: string; flow: { id: string; name: string }; permissions: readonly string[]; now: () => Date }) => FlowStepEvents;
    /** Resolves `secrets.<NAME>` while a step's config is rendered. */
    secrets?: FlowSecretResolver;
    /** Test hook: a scripted executor for a node id, used instead of its step type's `execute`. */
    executors?: Record<string, FlowStepExecutor>;
    timer?: FlowTimer;
    /** Called with the delay in ms when a run waits for a time due within the worker interval. */
    wake?: (afterMs: number) => void;
}

const ABORTED = Symbol('aborted');
/** The run's cancel was requested while a step executed: the step's signal is aborted and its result discarded. */
const CANCELLED = Symbol('cancelled');

interface StepFailure {
    code: string;
    message: string;
    /** What the step had when it failed (a command's exit code and text, an HTTP answer): kept on the row. */
    output?: unknown;
}

/** What one `advance` of a run holds. */
interface Work {
    run: FlowRunRecord;
    token: string;
    graph: CompiledGraph;
    state: FlowRunState;
    signal: AbortSignal;
    masker: SecretMasker;
    rows: Map<number, FlowRunStepRecord>;
    dirty: Set<number>;
    persisted: Set<number>;
    cancel: boolean;
    lost: boolean;
    announceStart: boolean;
    trimmed: boolean;
    /** When this server picked the run up (a start or a resume after a wait): `maxRunSeconds` counts from here, on top of `activeBase`. */
    resumedAt: number;
    /** The active time earlier claims used (`state.activeMs` when the run was claimed). */
    activeBase: number;
}

const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? 'null');

/** A row's input or output over 256 KB as JSON is replaced by a preview. */
function limitRow(value: unknown): unknown {
    if (value === undefined || value === null) return null;
    const text = JSON.stringify(value);
    if (text === undefined || Buffer.byteLength(text) <= MAX_ROW_BYTES) return value;
    return { truncated: true, preview: text.slice(0, ROW_PREVIEW_CHARS) };
}

/** The delay before retry number `attempt` (1 for the first retry) of a policy, at most one hour. */
export function retryDelayMs(strategy: string, delayMs: number, attempt: number): number {
    const ms = strategy === 'linear' ? delayMs * attempt : strategy === 'exponential' ? delayMs * 2 ** (attempt - 1) : delayMs;
    return Math.min(ms, MAX_RETRY_DELAY_MS);
}

/**
 * Advances a claimed run (contract section 9): moves its token until the run waits or ends, writes checkpoints as in
 * section 9a (pure steps in memory, rows buffered; one transaction before a step with side effects, one after it, one
 * at a wait and one at the end), and never writes after its claim is lost.
 */
/** The wake time of a wait for a signal that has no deadline: far enough never to be due. */
export const NO_DEADLINE = '9999-12-31T23:59:59.999Z';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const kindsOf = new WeakMap<object, { task: boolean; subflow: boolean; eventWait: boolean }>();
const nodeKinds = (graph: CompiledGraph, registry: FlowStepRegistry): { task: boolean; subflow: boolean; eventWait: boolean } => {
    let known = kindsOf.get(graph);
    if (!known) {
        const types = new Set([...graph.nodes.values()].map((n) => n.type));
        // A plugin's step that parks on events (`parksOnEvents`) owes the same cleanup as `control.waitForEvent`
        known = { task: types.has('human.task'), subflow: types.has('control.subflow'), eventWait: types.has('control.waitForEvent') || [...types].some((t) => registry.get(t)?.parksOnEvents === true) };
        kindsOf.set(graph, known);
    }
    return known;
};

export class FlowEngine {
    private readonly store: FlowsStore;
    private readonly bus: ICliEventBus;
    private readonly timer: FlowTimer;
    private readonly compiling = new Map<string, Promise<CompiledGraph | undefined>>();

    constructor(private readonly options: FlowEngineOptions) {
        this.store = options.store;
        this.bus = cliEventBusWithSource(options.eventBus, 'flows');
        this.timer = options.timer ?? REAL_TIMER;
    }

    private now(): Date {
        return this.options.clock();
    }

    private iso(date: Date = this.now()): string {
        return date.toISOString();
    }

    async advance(run: FlowRunRecord, claimToken: string, signal: AbortSignal): Promise<void> {
        const key = CompiledCache.key(run.flowId, run.flowVersion, run.id);
        const graph = await this.graphFor(key, run);
        const missing = !graph;
        const w: Work = {
            run: { ...run, startedAt: run.startedAt ?? this.iso() },
            token: claimToken,
            graph: graph ?? compileDefinition({ schema: 1, nodes: [], edges: [] }, this.options.registry),
            state: structuredClone(run.state),
            signal,
            masker: new SecretMasker(),
            rows: new Map(),
            dirty: new Set(),
            persisted: new Set(),
            cancel: run.cancelRequested,
            lost: false,
            announceStart: run.startedAt === null,
            resumedAt: this.now().getTime(),
            activeBase: run.state.activeMs ?? 0,
            trimmed: false,
        };
        // A run created without reading the definition (event and schedule starts) begins with its initial variables
        if (w.state.stepCount === 0 && w.state.tokens[0]?.nodeId === TRIGGER_NODE_ID && Object.keys(w.state.vars).length === 0) w.state.vars = structuredClone(w.graph.variables) as Record<string, unknown>;
        try {
            if (missing) await this.finish(w, 'failed', { error: { code: 'definition_missing', message: `the definition of version ${run.flowVersion} of flow ${run.flowName} is gone` } });
            else await this.loop(w);
        } finally {
            if (run.flowVersion === 0 && ['completed', 'failed', 'cancelled', 'timed_out'].includes(w.run.status)) this.options.compiled.drop(key);
        }
    }

    /** The compiled graph of the run's version: from the cache, else compiled once however many runs ask at the same time. */
    private graphFor(key: string, run: FlowRunRecord): Promise<CompiledGraph | undefined> {
        const hit = this.options.compiled.peek(key);
        if (hit) return Promise.resolve(hit);
        let pending = this.compiling.get(key);
        if (!pending) {
            pending = (async () => {
                const definition = run.flowVersion === 0 ? run.draftDefinition : (await this.store.getVersion(run.flowId, run.flowVersion))?.definition;
                return definition ? this.options.compiled.compile(key, run.flowId, definition) : undefined;
            })().finally(() => this.compiling.delete(key));
            this.compiling.set(key, pending);
        }
        return pending;
    }

    // ------------------------------------------------------------------ the loop

    private async loop(w: Work): Promise<void> {
        const { graph, state } = w;
        for (;;) {
            if (w.signal.aborted || w.lost) return;
            const tok = state.tokens[0];
            if (!tok) return this.finish(w, 'completed', { output: null });
            if (w.cancel) return this.finish(w, 'cancelled', {});
            const late = this.timedOut(w);
            if (late) return this.finish(w, 'timed_out', { error: { code: 'run_timeout', message: late === 'life' ? `the run is older than ${this.options.settings.maxRunDays ?? DEFAULT_MAX_RUN_DAYS} days` : `the run was active for more than ${this.options.settings.maxRunSeconds} seconds` } });
            if (tok.nodeId === TRIGGER_NODE_ID) {
                this.move(w, tok, TRIGGER_NODE_ID, 'out');
                continue;
            }
            const node = graph.nodes.get(tok.nodeId);
            if (!node) return this.finish(w, 'failed', { error: { code: 'step_error', message: `the node ${tok.nodeId} is not in the definition`, nodeId: tok.nodeId } });
            const entered = (state.visits[node.id] ?? 0) >= tok.visit;
            if (entered && tok.wait) {
                if (!(await this.resumeWait(w, node, tok))) return;
                continue;
            }
            if (!node.inline && !w.cancel && (await this.store.isCancelRequested(w.run.id))) {
                w.cancel = true;
                continue;
            }
            const maxSteps = this.options.settings.maxRunSteps ?? MAX_STEPS;
            if (!entered && state.stepCount >= maxSteps) {
                return this.finish(w, 'failed', { error: { code: 'step_limit', message: `a run may enter at most ${maxSteps} steps`, nodeId: node.id } });
            }
            if (w.run.debug && !entered && !(await this.debugGate(w, node, tok))) return;
            if (!(await this.runNode(w, node, tok, entered))) return;
        }
    }

    /**
     * A debug run before a step (contract 23.3): a token that was paused here is released by the debugger's answer (`step`, `continue` or `stop`;
     * silence for an hour cancels the run with `debug_timeout`), and a run that should pause (first, each, a breakpoint, after a `step`) parks
     * as a signal wait with the step not yet run. False when the run stopped here.
     */
    private async debugGate(w: Work, node: CompiledNode, tok: FlowRunToken): Promise<boolean> {
        const dbg = (w.state.debug ??= { breakpoints: [], mocks: {} });
        if (tok.pause) {
            const answer = tok.result;
            if (!answer) {
                await this.finish(w, 'cancelled', { error: { code: 'debug_timeout', message: 'the run stood paused for more than an hour', nodeId: node.id } });
                return false;
            }
            const out = (isObject(answer.output) ? answer.output : {}) as { action?: string; breakpoints?: string[]; mocks?: FlowDebugState['mocks'] };
            if (out.breakpoints) dbg.breakpoints = out.breakpoints;
            if (out.mocks) dbg.mocks = out.mocks;
            w.state.tokens = [{ id: tok.id, nodeId: tok.nodeId, visit: tok.visit, attempt: tok.attempt, ...(tok.from !== undefined ? { from: tok.from, via: tok.via } : {}) }];
            if (out.action === 'stop') {
                await this.finish(w, 'cancelled', {});
                return false;
            }
            if (out.action === 'continue') {
                dbg.pause = undefined;
                dbg.stepping = false;
            } else dbg.stepping = true;
            dbg.released = `${node.id}:${tok.visit}`;
            return true;
        }
        if (dbg.released === `${node.id}:${tok.visit}`) return true;
        const pause = dbg.stepping === true || dbg.pause === 'each' || (dbg.pause === 'first' && w.state.stepCount === 0) || dbg.breakpoints.includes(node.id);
        if (!pause) return true;
        w.state.tokens = [{ id: tok.id, nodeId: tok.nodeId, visit: tok.visit, attempt: tok.attempt, wait: true, signal: true, pause: true, ...(tok.from !== undefined ? { from: tok.from, via: tok.via } : {}) }];
        await this.park(w, this.iso(new Date(this.now().getTime() + DEBUG_PAUSE_MS)));
        return false;
    }

    /** What a step decided (23.2): the test of an `if`, the value a `switch` read, a loop's turn. */
    private decide(w: Work, node: CompiledNode, row: FlowRunStepRecord, port: string, output: unknown): void {
        const source = (key: string): string => String((node.config as Record<string, unknown>)[key] ?? '');
        const input = (row.input ?? {}) as Record<string, unknown>;
        const trace = this.trace(w, row)!;
        // A mocked step evaluated nothing: the port is the mock's
        if (trace.mocked) return;
        if (node.type === 'control.if') trace.decision = { expression: source('condition'), value: (output as { result?: unknown })?.result ?? null, port };
        else if (node.type === 'control.switch') trace.decision = { expression: source('value'), value: input.value ?? null, port };
        else if (node.type === 'control.loop') trace.decision = { expression: 'items', value: output, port };
    }

    /** The trace of a debug run's step row (created with the first thing recorded). */
    private trace(w: Work, row: FlowRunStepRecord): FlowStepTrace | undefined {
        return w.run.debug ? (row.trace ??= newTrace()) : undefined;
    }

    private traceEvent(w: Work, row: FlowRunStepRecord, what: string, detail?: string): void {
        const trace = this.trace(w, row);
        trace?.events.push({ at: this.iso(), what, ...(detail !== undefined ? { detail: w.masker.text(detail) } : {}) });
    }

    /** `maxRunSeconds` bounds the time since the run started or was last picked up (waits and tasks do not use it up); `maxRunDays` bounds the whole life. */
    private timedOut(w: Work): 'active' | 'life' | false {
        const now = this.now().getTime();
        const started = Date.parse(w.run.startedAt ?? this.iso());
        if (now - started > (this.options.settings.maxRunDays ?? DEFAULT_MAX_RUN_DAYS) * 86_400_000) return 'life';
        return w.activeBase + (now - w.resumedAt) > this.options.settings.maxRunSeconds * 1000 ? 'active' : false;
    }

    private move(w: Work, tok: FlowRunToken, nodeId: string, port: string): void {
        const next = w.graph.next(nodeId, port);
        w.state.tokens = next ? [{ id: tok.id, nodeId: next, visit: (w.state.visits[next] ?? 0) + 1, attempt: 1, from: nodeId, via: port }] : [];
    }

    // ------------------------------------------------------------------ rows

    private newRow(w: Work, seq: number, node: CompiledNode, attempt: number): FlowRunStepRecord {
        return { runId: w.run.id, seq, nodeId: node.id, type: node.type, status: 'running', visit: w.state.visits[node.id] ?? 1, attempt, port: null, input: null, output: null, error: null, startedAt: this.iso(), completedAt: null };
    }

    private async loadRow(w: Work, seq: number, node: CompiledNode, attempt: number): Promise<FlowRunStepRecord> {
        const cached = w.rows.get(seq);
        if (cached) return cached;
        const page = await this.store.listSteps(w.run.id, { page: seq, size: 1, skip: seq - 1 });
        const found = page.items[0];
        return found && found.seq === seq && found.nodeId === node.id ? found : this.newRow(w, seq, node, attempt);
    }

    private setRow(w: Work, row: FlowRunStepRecord): void {
        w.rows.set(row.seq, row);
        w.dirty.add(row.seq);
    }

    // ------------------------------------------------------------------ one node

    private context(w: Work): FlowContext {
        return {
            trigger: w.run.trigger,
            steps: w.state.steps,
            vars: w.state.vars,
            run: { id: w.run.id, correlationId: w.run.correlationId, hops: w.run.hops, ...(w.run.startedAt ? { startedAt: w.run.startedAt } : {}), ...(w.state.lastError ? { error: w.state.lastError } : {}) },
            flow: { id: w.run.flowId, name: w.run.flowName, version: w.run.flowVersion },
        };
    }

    /** Returns false when the run stopped here (finished, waiting, aborted or claim lost). */
    private async runNode(w: Work, node: CompiledNode, tok: FlowRunToken, entered: boolean): Promise<boolean> {
        const { state } = w;
        let seq: number;
        let row: FlowRunStepRecord;
        if (!entered) {
            state.visits[node.id] = tok.visit;
            seq = ++state.stepCount;
            row = this.newRow(w, seq, node, tok.attempt);
        } else {
            seq = state.stepCount;
            row = { ...(await this.loadRow(w, seq, node, tok.attempt)), status: 'running', attempt: tok.attempt, port: null, error: null, completedAt: null };
        }

        if (w.run.debug) {
            const trace = this.trace(w, row)!;
            if (!trace.vars) {
                const text = JSON.stringify(w.state.vars) ?? '{}';
                trace.vars = text.length > MAX_TRACE_VARS_BYTES ? { truncated: true } : (w.masker.value(JSON.parse(text)) as Record<string, unknown>);
            }
            this.traceEvent(w, row, 'started', tok.attempt > 1 ? `attempt ${tok.attempt}` : undefined);
            const mock = w.state.debug?.mocks[node.id];
            if (mock) {
                trace.mocked = true;
                this.traceEvent(w, row, 'mocked', `port ${mock.port}`);
                row.input = null;
                this.setRow(w, row);
                return this.applyResult(w, node, tok, row, { port: mock.port, output: mock.output === undefined ? null : mock.output });
            }
        }
        const step = this.options.registry.get(node.type);
        const execute = this.options.executors?.[node.id] ?? step?.execute?.bind(step);
        let rendered: Record<string, unknown> | undefined;
        let failure: StepFailure | undefined;
        const scripted = !!this.options.executors?.[node.id];
        const missing = step ? missingPermissions(step.requiredPermissions ?? [], w.graph.permissions) : [];
        if (!step || (!scripted && !this.options.registry.isAvailable(node.type)) || !execute) {
            const why = step?.unavailableReason?.();
            failure = { code: 'step_unavailable', message: `the step type ${node.type} is not available${why ? `: ${why}` : ''}` };
        } else if (missing.length) {
            // The flow must grant what its steps need, checked again at run time (the definition may predate a type's new requirement)
            failure = { code: 'permission_denied', message: `the flow does not grant ${missing.join(', ')}, which ${node.type} needs` };
        } else {
            try {
                rendered = node.render({ ...this.context(w), ...(step.secrets ? { secrets: w.masker.reader(this.options.secrets, { id: w.run.flowId, name: w.run.flowName }) } : {}) }, { now: () => this.now() }) as Record<string, unknown>;
                const problems = node.schema ? checkRenderedConfig(node.schema, rendered).filter((i) => i.severity === 'error') : [];
                if (problems.length) failure = { code: 'config_error', message: problems.map((p) => p.message).join('; ') };
            } catch (err) {
                failure = { code: 'config_error', message: err instanceof Error ? err.message : String(err) };
            }
        }
        row.input = limitRow(w.masker.value(rendered ?? null));
        if (w.run.debug && rendered && !failure) this.trace(w, row)!.evaluations = evaluationsOf(node.config, rendered, node.schema, (v) => w.masker.value(v));
        this.setRow(w, row);

        if (failure) return this.failStep(w, node, tok, row, failure);

        if (!node.inline && !(await this.checkpoint(w, {}))) return false;

        let result: FlowStepResult;
        try {
            // A built-in inline step is pure and runs in place; an inline step a plugin added has the step timeout and the abort signal like any other
            // (only its checkpoint is shared with the steps around it)
            const pure = node.inline && this.options.registry.pluginOf(node.type) === 'flows';
            result = pure ? await execute!(this.stepContext(w, node, rendered!, new AbortController().signal)) : await this.runStep(w, node, execute!, rendered!);
        } catch (err) {
            if (err === ABORTED || w.lost || w.signal.aborted) return false;
            if (err === CANCELLED) {
                // The step ends cancelled; the loop then ends the run cancelled
                this.traceEvent(w, row, 'aborted', 'the run was cancelled');
                row.status = 'cancelled';
                row.completedAt = this.iso();
                row.error = null;
                this.setRow(w, row);
                return true;
            }
            return this.failStep(w, node, tok, row, this.toFailure(err));
        }
        return this.applyResult(w, node, tok, row, result);
    }

    private toFailure(err: unknown): StepFailure {
        if (err instanceof FlowStepError) return { code: err.code, message: err.message, output: err.output };
        return { code: 'step_error', message: err instanceof Error ? err.message : String(err) };
    }

    /**
     * Whether the token of a loop comes back from the loop's own body. Not when it comes from outside it, nor over the `each` port of another
     * loop (the loop is then inside that one, and starts over with each of its iterations).
     */
    private fromBody(w: Work, node: CompiledNode): boolean {
        const tok = w.state.tokens[0];
        if (!tok?.from || !node.body?.has(tok.from)) return false;
        return !(tok.via === 'each' && tok.from !== node.id && w.graph.nodes.get(tok.from)?.type === 'control.loop');
    }

    private stepContext(w: Work, node: CompiledNode, config: Record<string, unknown>, signal: AbortSignal): FlowStepContext {
        const name = `flow:${w.run.flowName}`;
        const mask = (text: unknown) => (typeof text === 'string' ? w.masker.text(text) : text);
        const logger = this.options.logger;
        return {
            config,
            rawConfig: node.config,
            context: this.context(w),
            idempotencyKey: `${w.run.id}:${node.id}:${w.state.visits[node.id]}`,
            signal,
            timeoutMs: node.policy.timeoutMs,
            // `flow` says that a command or a tool this step runs acts as the flow (plugins that know flows, tasks among them, check its memberships and count one more level of depth)
            caller: markFlowCaller({ userId: name, userName: name, permissions: [...w.graph.permissions], flow: { id: w.run.flowId, name: w.run.flowName, runId: w.run.id, hops: w.run.hops, correlationId: w.run.correlationId } }),
            logger: {
                debug: (message, ...args) => logger?.debug(w.masker.text(String(message)), ...args.map(mask)),
                info: (message, ...args) => logger?.info(w.masker.text(String(message)), ...args.map(mask)),
                warn: (message, ...args) => logger?.warn(w.masker.text(String(message)), ...args.map(mask)),
                error: (message, ...args) => logger?.error(w.masker.text(String(message)), ...args.map(mask)),
            },
            now: () => this.now(),
            flow: { id: w.run.flowId, name: w.run.flowName, version: w.run.flowVersion },
            runId: w.run.id,
            nodeId: node.id,
            visit: w.state.visits[node.id],
            ...(node.body ? { fromBody: this.fromBody(w, node) } : {}),
            secrets: w.masker.reader(this.options.secrets, { id: w.run.flowId, name: w.run.flowName }),
            ...(w.run.debug ? { debug: true } : {}),
            ...(this.options.eventWaits && this.options.registry.get(node.type)?.parksOnEvents
                ? { events: this.options.eventWaits({ runId: w.run.id, nodeId: node.id, visit: w.state.visits[node.id], stepType: node.type, flow: { id: w.run.flowId, name: w.run.flowName }, permissions: w.graph.permissions, now: () => this.now() }) }
                : {}),
        };
    }

    /** Runs a step with its timeout, renewing the lease while it works; rejects with {@link ABORTED} when the engine is stopped or the claim is lost. */
    private async runStep(w: Work, node: CompiledNode, execute: FlowStepExecutor, config: Record<string, unknown>): Promise<FlowStepResult> {
        const ctrl = new AbortController();
        const onOuter = () => ctrl.abort();
        w.signal.addEventListener('abort', onOuter, { once: true });
        let timedOut = false;
        let cancelled = false;
        let finished = false;
        let leaseHandle: unknown;
        let cancelHandle: unknown;
        let timeoutHandle: unknown;
        const timeout = new Promise<never>((_, reject) => {
            timeoutHandle = this.timer.set(() => {
                timedOut = true;
                // Rejected first, so the executor's own rejection on the abort signal does not win the race
                reject(new FlowStepError('step_timeout', `the step did not finish within ${node.policy.timeoutMs / 1000} seconds`));
                ctrl.abort();
            }, node.policy.timeoutMs);
        });
        let cancelStep: (reason: symbol) => void = () => undefined;
        const aborted = new Promise<never>((_, reject) => {
            cancelStep = reject;
            ctrl.signal.addEventListener('abort', () => {
                if (!timedOut && !cancelled) reject(ABORTED);
            });
        });
        timeout.catch(() => undefined);
        aborted.catch(() => undefined);
        const renew = (): void => {
            leaseHandle = this.timer.set(async () => {
                if (finished) return;
                try {
                    if (!(await this.store.renewLease(w.run.id, w.token, this.iso(new Date(this.now().getTime() + LEASE_MS))))) {
                        w.lost = true;
                        ctrl.abort();
                        return;
                    }
                } catch (err) {
                    this.options.logger?.warn(`flows: renewing the lease of run ${w.run.id} failed: ${err instanceof Error ? err.message : String(err)}`);
                }
                if (!finished) renew();
            }, LEASE_RENEW_MS);
        };
        renew();
        // A cancel of the run aborts the executing step's signal; the step ends `cancelled` and its result is discarded
        const poll = (): void => {
            cancelHandle = this.timer.set(async () => {
                if (finished) return;
                try {
                    if (await this.store.isCancelRequested(w.run.id)) {
                        cancelled = true;
                        w.cancel = true;
                        cancelStep(CANCELLED);
                        ctrl.abort();
                        return;
                    }
                } catch (err) {
                    this.options.logger?.warn(`flows: looking for a cancel of run ${w.run.id} failed: ${err instanceof Error ? err.message : String(err)}`);
                }
                if (!finished) poll();
            }, CANCEL_POLL_MS);
        };
        poll();
        let pending: Promise<FlowStepResult>;
        try {
            pending = Promise.resolve(execute(this.stepContext(w, node, config, ctrl.signal)));
        } catch (err) {
            pending = Promise.reject(err);
        }
        pending.catch(() => undefined);
        try {
            return await Promise.race([pending, timeout, aborted]);
        } finally {
            finished = true;
            this.timer.clear(timeoutHandle);
            this.timer.clear(leaseHandle);
            this.timer.clear(cancelHandle);
            w.signal.removeEventListener('abort', onOuter);
        }
    }

    private async applyResult(w: Work, node: CompiledNode, tok: FlowRunToken, row: FlowRunStepRecord, result: FlowStepResult): Promise<boolean> {
        const { state } = w;
        const outputOf = (value: unknown): unknown => (value === undefined ? null : value);

        if ('wait' in result) {
            // A signal wait without a deadline lasts until the signal (the claim query never sees a far date as due)
            const wakeAt = result.wait.until ?? NO_DEADLINE;
            row.status = 'waiting';
            row.completedAt = null;
            row.error = null;
            if (result.wait.note !== undefined) row.output = limitRow(w.masker.value(result.wait.note));
            this.traceEvent(w, row, 'parked', (result.wait.note as { event?: string } | undefined)?.event ? `event ${(result.wait.note as { event: string }).event}` : result.wait.signal ? `signal${result.wait.until ? `, until ${result.wait.until}` : ''}` : `until ${wakeAt}`);
            this.setRow(w, row);
            state.tokens = [{ id: tok.id, nodeId: node.id, visit: tok.visit, attempt: tok.attempt, wait: true, ...(tok.from !== undefined ? { from: tok.from, via: tok.via } : {}), ...(result.wait.signal ? { signal: true as const } : {}) }];
            return this.park(w, wakeAt);
        }

        if ('end' in result) {
            if (result.end === 'completed') {
                const output = outputOf(result.output);
                row.status = 'completed';
                row.port = null;
                row.output = limitRow(w.masker.value(output));
                row.completedAt = this.iso();
                this.setRow(w, row);
                state.steps[node.id] = { output };
                state.tokens = [];
                await this.finish(w, 'completed', { output });
                return false;
            }
            return this.failStep(w, node, tok, row, { code: result.error?.code ?? 'failed', message: result.error?.message ?? 'failed' }, true);
        }

        const output = outputOf(result.output);
        if (sizeOf(output) > MAX_OUTPUT_BYTES) return this.failStep(w, node, tok, row, { code: 'step_error', message: 'the step output is larger than 1 MB' });
        row.status = 'completed';
        row.port = result.port;
        row.output = limitRow(w.masker.value(output));
        row.error = null;
        row.completedAt = this.iso();
        if (w.run.debug) this.decide(w, node, row, result.port, output);
        // A step with the `cache` option that answered from the cache (contract 35.6)
        if (node.config?.cache && (output as { cached?: unknown } | null)?.cached === true) this.traceEvent(w, row, 'from cache');
        this.setRow(w, row);
        state.steps[node.id] = { output };
        if (result.vars) Object.assign(state.vars, result.vars);
        this.move(w, tok, node.id, result.port);
        // The result of a step with side effects is durable before the next one starts
        if (!node.inline && !(await this.checkpoint(w, {}))) return false;
        return true;
    }

    /** A step failed: retry later, or end the row `failed` and let `onError` decide (`endRun`: `control.fail` always fails the run). */
    private async failStep(w: Work, node: CompiledNode, tok: FlowRunToken, row: FlowRunStepRecord, failure: StepFailure, endRun = false): Promise<boolean> {
        const error = { code: failure.code, message: w.masker.text(failure.message) };
        row.error = error;
        if (failure.code === 'step_timeout') this.traceEvent(w, row, 'timed out', error.message);
        if (failure.output !== undefined) row.output = limitRow(w.masker.value(failure.output));
        const policy = node.policy;
        if (!endRun && !NEVER_RETRIED.has(failure.code) && tok.attempt <= policy.retries) {
            row.status = 'waiting';
            row.completedAt = null;
            const delay = retryDelayMs(policy.retryStrategy, policy.retryDelayMs, tok.attempt);
            this.traceEvent(w, row, 'retry scheduled', `${error.message}; next attempt at ${this.iso(new Date(this.now().getTime() + delay))}`);
            this.setRow(w, row);
            w.state.tokens = [{ id: tok.id, nodeId: node.id, visit: tok.visit, attempt: tok.attempt + 1, ...(tok.from !== undefined ? { from: tok.from, via: tok.via } : {}) }];
            return this.park(w, this.iso(new Date(this.now().getTime() + delay)));
        }
        row.status = 'failed';
        row.port = null;
        row.completedAt = this.iso();
        this.setRow(w, row);
        // What the step had when it failed (an HTTP answer, a command's text) is readable by the error branch; over 1 MB only a preview is kept
        const kept = failure.output === undefined ? undefined : sizeOf(failure.output) > MAX_OUTPUT_BYTES ? { truncated: true, preview: JSON.stringify(failure.output).slice(0, ROW_PREVIEW_CHARS) } : failure.output;
        w.state.steps[node.id] = kept === undefined ? { error } : { error, output: kept };
        if (endRun || policy.onError === 'fail') {
            w.state.tokens = [];
            await this.finish(w, 'failed', { error: { ...error, nodeId: node.id } });
            return false;
        }
        w.state.lastError = { step: node.id, code: error.code, message: error.message };
        this.move(w, tok, node.id, policy.onError === 'continue' ? 'out' : 'error');
        if (!node.inline && !(await this.checkpoint(w, {}))) return false;
        return true;
    }

    /** Completes the node that waited; false when the run ended instead (a failed wait with no branch). */
    private async resumeWait(w: Work, node: CompiledNode, tok: FlowRunToken): Promise<boolean> {
        const row = { ...(await this.loadRow(w, w.state.stepCount, node, tok.attempt)) };
        if (tok.signal) {
            if (tok.result?.error) return this.failStep(w, node, tok, row, { code: tok.result.error.code, message: tok.result.error.message });
            // Woken by a signal: its result decides the port; woken by the clock: the step timed out
            const delivered = tok.result ?? { port: 'timeout', output: { timedOut: true } };
            // Left by the clock: the rows of this visit's event waits were never delivered, so they go now (not when the run ends)
            if (!tok.result && (node.type === 'control.waitForEvent' || this.options.registry.get(node.type)?.parksOnEvents === true)) {
                await this.store.deleteEventWaits({ runId: w.run.id, stepId: node.id, tokenId: String(w.state.visits[node.id] ?? 1) });
            }
            const out = delivered.output === undefined ? null : delivered.output;
            if (w.run.debug) {
                this.traceEvent(w, row, 'resumed', tok.result ? `signal: ${delivered.port}` : 'timer');
                if (!tok.result) this.traceEvent(w, row, 'timed out', 'no signal came before the deadline');
                if (node.type === 'human.task') this.trace(w, row)!.decision = { expression: 'outcome', value: delivered.port, port: delivered.port };
            }
            row.status = 'completed';
            row.port = delivered.port;
            row.output = limitRow(w.masker.value(out));
            row.error = null;
            row.completedAt = this.iso();
            this.setRow(w, row);
            w.state.steps[node.id] = { output: out };
            if (delivered.vars) Object.assign(w.state.vars, delivered.vars);
            this.move(w, tok, node.id, delivered.port);
            return true;
        }
        const output = { resumedAt: this.iso() };
        this.traceEvent(w, row, 'resumed', 'timer');
        row.status = 'completed';
        row.port = 'out';
        row.output = output;
        row.error = null;
        row.completedAt = output.resumedAt;
        this.setRow(w, row);
        w.state.steps[node.id] = { output };
        this.move(w, tok, node.id, 'out');
        return true;
    }

    /** The run waits: one checkpoint with the buffered rows, the claim released, and a wake-up when it is due soon. */
    private async park(w: Work, wakeAt: string): Promise<boolean> {
        // maxRunDays bounds every wait: a run is due at the latest the moment it is older than the days it may live (then it ends timed_out)
        const lifeEnd = this.iso(new Date(Date.parse(w.run.startedAt ?? this.iso()) + (this.options.settings.maxRunDays ?? DEFAULT_MAX_RUN_DAYS) * 86_400_000 + 1));
        if (lifeEnd < wakeAt) wakeAt = lifeEnd;
        // What it waits for, written with the park and cleared by the claim that resumes it (contract 23.1)
        const tok = w.state.tokens[0];
        const waitType = tok ? w.graph.nodes.get(tok.nodeId)?.type : undefined;
        const waitKind: FlowWaitKind = tok?.pause ? 'debugger' : !tok?.wait ? 'retry' : waitType === 'human.task' ? 'task' : waitType === 'control.waitForEvent' || (waitType !== undefined && this.options.registry.get(waitType)?.parksOnEvents === true) ? 'event' : waitType === 'control.subflow' ? 'subflow' : 'timer';
        const waitNode = tok ? w.graph.nodes.get(tok.nodeId) : undefined;
        const stepName = (w.graph.definition.nodes.find((n) => n.id === tok?.nodeId) as { title?: string } | undefined)?.title ?? tok?.nodeId ?? '';
        const why = describeWait(waitKind, { row: tok ? w.rows.get(w.state.stepCount) : undefined, attempt: tok ? tok.attempt - 1 : undefined, retries: waitNode?.policy.retries, wakeAt, stepName });
        if (!(await this.checkpoint(w, { status: 'waiting', wakeAt, claimToken: null, leaseUntil: null, waitKind, waitNodeId: tok?.nodeId ?? null, waitSince: this.iso(), waitRef: why.ref ?? null, waitDetail: why.detail ?? null, waitData: why.data ?? null }))) return false;
        await this.emit(w, 'flow:run-waiting');
        const delay = Date.parse(wakeAt) - this.now().getTime();
        // A signal wait may have been handed a signal that came before the park (the store did it in the checkpoint): look at once
        if (this.options.wake && (w.state.tokens[0]?.signal || delay <= (this.options.settings.workerIntervalMs ?? 2000))) this.options.wake(w.state.tokens[0]?.signal ? 0 : Math.max(0, delay));
        return false;
    }

    // ------------------------------------------------------------------ the end

    private async finish(w: Work, status: Extract<FlowRunStatus, 'completed' | 'failed' | 'cancelled' | 'timed_out'>, result: { output?: unknown; error?: FlowRunError }): Promise<void> {
        const error = result.error ? { ...result.error, message: w.masker.text(result.error.message) } : null;
        if (status === 'cancelled' || status === 'timed_out') await this.closeWaitingRow(w, status, error);
        const completedAt = this.iso();
        // What the end owes others happens before the final save: if this process dies in between, the run is claimed again and ends again
        if (this.options.onRunEnd && !w.lost) {
            const flags = nodeKinds(w.graph, this.options.registry);
            const child = isObject(w.run.trigger) && (w.run.trigger as { kind?: unknown }).kind === 'flow';
            if (flags.task || flags.subflow || flags.eventWait || child) await this.options.onRunEnd({ ...w.run, status, output: result.output ?? null, error, completedAt, state: w.state }, flags);
        }
        const ok = await this.checkpoint(w, { status, output: result.output ?? null, error, completedAt, wakeAt: null, claimToken: null, leaseUntil: null });
        if (ok) await this.emit(w, status === 'timed_out' ? 'flow:run-failed' : `flow:run-${status}`);
    }

    /** A run that ends while a step waits closes that step with it: `cancelled` for a cancelled run, `timed_out` (with the run's error) for a run limit. */
    private async closeWaitingRow(w: Work, status: 'cancelled' | 'timed_out', error: FlowRunError | null): Promise<void> {
        const tok = w.state.tokens[0];
        const node = tok ? w.graph.nodes.get(tok.nodeId) : undefined;
        if (!tok || !node) return;
        // A step waits for a signal or a time (`wait`), or for its next attempt after a failure: either way its row is the latest one, still `waiting`
        const row = { ...(await this.loadRow(w, w.state.stepCount, node, tok.attempt)) };
        if (row.status !== 'waiting' || row.nodeId !== node.id || row.visit !== tok.visit) return;
        row.status = status;
        row.completedAt = this.iso();
        if (status === 'timed_out' && error) row.error = { code: error.code, message: error.message };
        this.setRow(w, row);
    }

    // ------------------------------------------------------------------ checkpoints

    /** One transaction: the run, the buffered rows and the state, on the claim. False when the claim was lost (nothing was written). */
    private async checkpoint(w: Work, patch: Partial<FlowRunRecord>): Promise<boolean> {
        if (w.lost) return false;
        if (!w.trimmed && sizeOf(w.state) > MAX_STATE_BYTES) {
            w.trimmed = true;
            Object.assign(w.state, { steps: {}, vars: {}, tokens: [] });
            await this.finish(w, 'failed', { error: { code: 'state_too_large', message: 'the run state is larger than 4 MB' } });
            return false;
        }
        // Secret values read during the run leave the state and the output before they are saved. The working state is
        // masked too, so a later step that reads an earlier step's output or a variable sees `***` where the secret was
        // (the same as after a resume): a flow passes a secret on through `secrets.<NAME>` in the config that needs it.
        if (w.masker.size) {
            const masked = w.masker.value(w.state);
            w.state.vars = masked.vars;
            w.state.steps = masked.steps;
            if (patch.output !== undefined) patch = { ...patch, output: w.masker.value(patch.output) };
        }
        // The active time used so far goes into the state with every checkpoint: another claim (after a crash, or after a wait) goes on from it
        w.state.activeMs = w.activeBase + Math.max(0, this.now().getTime() - w.resumedAt);
        const insert: FlowRunStepRecord[] = [];
        const update: FlowRunStepRecord[] = [];
        for (const seq of w.dirty) {
            const row = w.rows.get(seq)!;
            if (row.trace) row.trace = sealTrace(row.trace, undefined);
            (w.persisted.has(seq) ? update : insert).push(row);
        }
        const status = patch.status ?? 'running';
        const next: FlowRunRecord = {
            ...w.run,
            status,
            state: w.state,
            wakeAt: null,
            waitKind: null,
            waitNodeId: null,
            waitSince: null,
            waitRef: null,
            waitDetail: null,
            waitData: null,
            ...patch,
            claimToken: patch.claimToken !== undefined ? patch.claimToken : w.token,
            leaseUntil: patch.leaseUntil !== undefined ? patch.leaseUntil : status === 'running' ? this.iso(new Date(this.now().getTime() + LEASE_MS)) : null,
        };
        const ok = await this.store.saveRun(next, w.token, { insert, update });
        if (!ok) {
            w.lost = true;
            return false;
        }
        for (const seq of w.dirty) w.persisted.add(seq);
        w.dirty.clear();
        w.run = next;
        if (w.announceStart) {
            w.announceStart = false;
            await this.emit(w, 'flow:run-started', 'running');
        }
        return true;
    }

    /** True when a guard of another plugin may hide the data of this flow's runs: the error text then stays out of the events (anyone with flows:read gets them). */
    private async restricted(w: Work): Promise<boolean> {
        try {
            return (await this.options.restricts?.({ id: w.run.flowId, name: w.run.flowName })) === true;
        } catch {
            return true;
        }
    }

    private async emit(w: Work, type: string, status: string = w.run.status): Promise<void> {
        try {
            await this.bus.publish(
                type,
                { flowId: w.run.flowId, name: w.run.flowName, runId: w.run.id, status, ...(w.run.error ? { error: (await this.restricted(w)) ? { ...w.run.error, message: '[hidden]' } : w.run.error } : {}) },
                { permission: 'flows:read' },
                { correlationId: w.run.correlationId, hops: w.run.hops },
            );
        } catch (err) {
            this.options.logger?.warn(`flows: publishing ${type} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}
