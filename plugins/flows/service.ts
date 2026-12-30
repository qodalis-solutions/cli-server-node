import { createHash, randomUUID } from 'crypto';
import {
    QD_SECRET_REFERENCE_REFUSAL,
    actorsEmpty,
    type FlowActors,
    FlowStepError,
    PagingError,
    ParameterValuesError,
    checkParameterValues,
    parametersToSchema,
    validateParameters,
    hasQdPermission,
    hostAllowed,
    type ParameterDefinition,
    qdEventBusWithSource,
    pagingOf,
    type AuditEntry,
    type QdPluginLogger,
    type FlowSignalResult,
    type FlowStepContext,
    type FlowStepType,
    type IQdCache,
    type IQdEventBus,
    type PageRequest,
} from '@qodalis/server-abstractions';
import { FlowsError } from './errors';
import { FlowGuardSet, runNeedsPublishGuard, hideListRow, hideRun, hideStep } from './guards';
import { DEFAULT_FLOW_STATS_RANGE, FLOW_STATS_RANGES, flowStats, type FlowStatsRange } from './stats';
import {
    DEFAULT_LIMITS,
    FLOW_NAME_PATTERN,
    RESERVED_FLOW_NAMES,
    MAX_DEFINITION_BYTES,
    MAX_EDGES,
    MAX_NODES,
    TRIGGER_NODE_ID,
    canonicalize,
    parseDuration,
    scopeProblem,
    type FlowDefinition,
    type FlowIssue,
    type FlowScope,
} from './model';
import { readFlowYaml, type FlowYamlError } from './yaml/read';
import { writeFlowYaml } from './yaml/write';
import { checkConfig, checkInput, checkRenderedConfig } from './steps/check-config';
import { SecretMasker, type FlowSecretResolver } from './secrets';
import { secretNamesOf } from './secret-rules';
import { checkExpression as checkExpressionText, evaluate as evaluateExpression, isTruthy } from './expression';
import type { FlowStepCatalogEntry, FlowStepRegistry } from './steps/registry';
import { stepCacheTag } from './steps/step-cache';
import {
    ACTIVE_RUN_STATUSES,
    FINISHED_RUN_STATUSES,
    FlowNameTakenError,
    STORED_WAIT_KINDS,
    type FlowDebugState,
    type FlowWaitKind,
    type FlowLimitColumns,
    type FlowListRow,
    type FlowRecipe,
    type FlowRecord,
    type FlowRunListRow,
    type FlowRunRecord,
    type FlowRunStepRecord,
    type FlowRunState,
    type FlowRunStatus,
    type FlowsStore,
    type FlowTrigger,
} from './store';
import { isValid, validateDefinition } from './validate';
import { waitingFor, WORKER_WAIT_MS, type FlowWaitingFor } from './waiting';

/** Who is calling: a signed-in user with their permissions, or the system (sources, jobs, code), which may do everything. */
export interface FlowsCaller {
    userId?: string;
    userName?: string;
    /** The caller's groups and API token, when known: the rules of the vault judge a person by them. */
    groups?: string[];
    tokenId?: string;
    can(permission: string): boolean;
    /** The caller's permission names, when known (a run's identity carries them). */
    permissions?: string[];
}

export const SYSTEM_CALLER: FlowsCaller = { userId: 'system', userName: 'system', can: () => true };

export const FlowsPermissions = {
    read: 'flows:read',
    edit: 'flows:edit',
    publish: 'flows:publish',
    run: 'flows:run',
    tasks: 'flows:tasks',
    cache: 'flows:cache',
    admin: 'flows:admin',
} as const;

export interface FlowsServiceSettings {
    maxRunSeconds?: number;
    maxRunDays?: number;
    runRetentionDays?: number;
    /** The plugin option `cacheNamespaces` (a `cache.invalidate` step may name them besides `flows.steps`). */
    cacheNamespaces?: string[];
}

export interface FlowsServiceOptions {
    /** The plugin setting `httpAllowedHosts` (empty: any public host): `checkHttpTarget` answers for it, the HTTP step enforces it again at run. */
    httpAllowedHosts?: () => string[];
    /** Where `{{ secrets.x }}` reads (also for the jobs that render their templates through the service). */
    secrets?: FlowSecretResolver;
    store: FlowsStore;
    registry: FlowStepRegistry;
    eventBus: IQdEventBus;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    clock?: () => Date;
    logger?: QdPluginLogger;
    permissions: { has(name: string): boolean };
    commandPermissions?(command: string): string[];
    /** True for an event type another plugin declares and does not let flows publish (`publishable` unset): a literal one in `publish_event` is `reserved_event_type`. */
    reservedEventType?(type: string): boolean;
    eventTrigger?(type: string, permissions: string[]): { code: string; message: string } | undefined;
    /** Closes the open tasks of a run (their notifications too): deleting a flow with `force` does it for every run it cancels, before the runs are deleted. */
    closeRunTasks?(runId: string): Promise<unknown>;
    settings?: FlowsServiceSettings;
    /** Called after a run is queued, so the worker looks for it now instead of at its next tick. */
    onRunQueued?(): void;
    /** The title of a definition source (`originTitle` of a flow). */
    originTitle?(source: string): string | undefined;
    /** Resolves once the flows store is opened and migrated; rejects when it failed (`FlowsNamesPort.ready`). */
    ready?(): Promise<void>;
    /** What other plugins guard about flows: who reads run data, who puts a version live (spec 19.1). */
    guards?: FlowGuardSet;
    /**
     * Whether the caller may use the named secret (the rules of the vault, in the caller's own view): saving a definition that newly reads a secret the caller
     * may not use is refused, so a flow cannot be used to read what its author could not. Existing references keep working. Without it nothing is checked.
     */
    secretUse?(caller: FlowsCaller, name: string): boolean;
}

/** What the sources part of the service needs of the definition sources (set by the plugin once they exist). */
export interface FlowSourcesPort {
    list(): Array<Record<string, unknown>>;
    reload(id: string): Promise<Record<string, unknown>>;
}

/** A flow a definition source holds, applied with the source's trust (no permission or escalation checks). */
export interface SourceFlowInput {
    name: string;
    title: string;
    description: string;
    definition: unknown;
    /** The document's `enabled` key; undefined when it has none. */
    enabled?: boolean;
    hash: string;
    source: string;
    /** The file the flow was read from; null for code. */
    detail: string | null;
}

/** What started a run by hand: a person, or a `control.subflow` step of another run (which waits for it, or not). */
/** `checkedAtSave`: started by a job, a custom action or a subflow step whose saving already checked that the saver may run the flow (runners are for people, so run time does not check them). */
/** `templatedName`: the flow's name was a template, so saving could not check the runners: such a start only reaches a flow that names none (`permission_denied` otherwise). */
export type FlowRunOrigin = { kind: 'manual'; checkedAtSave?: true; templatedName?: true } | { kind: 'flow'; parent: { runId: string; nodeId: string; visit: number }; wait: boolean; hops: number; correlationId: string; templatedName?: true };

export interface FlowView extends FlowListRow {
    /** The caller may start the flow by hand (`flows:run` and, when the flow names runners, a match): the Run button follows it. */
    canRun?: boolean;
    originTitle?: string;
    /** The JSON Schema of what the manual trigger of the draft asks for: from its `params`, or its own `inputSchema`; absent when it asks for nothing (the run dialog builds its form from it). */
    inputSchema?: Record<string, unknown>;
    definition: FlowDefinition;
    draftRevision: number;
    issues: FlowIssue[];
    /** The last time the flow's trigger failed to judge an event (a plugin trigger that threw), in this process; the event batch went on without it. */
    lastTriggerError?: { message: string; at: string; code?: string };
}

/** What a start may carry besides `input` and `version`: `fromRun`, and the debug options (contract 23.3). */
export interface FlowStartBody {
    input?: unknown;
    version?: number | 'draft';
    /** A run whose input and trigger payload are used instead of `input`. */
    fromRun?: string;
    /** A test run: the payload carries `test: true` (the input is an object that has it), `overlap` is not applied (`maxQueued` still is: a test really does the work); the caller still needs `flows:run`. */
    test?: boolean;
    debug?: boolean;
    pause?: 'first' | 'each';
    breakpoints?: string[];
    mocks?: Record<string, { port: string; output?: unknown }>;
}

export interface FlowRunView extends Omit<FlowRunRecord, 'claimToken' | 'leaseUntil' | 'draftDefinition'> {
    /** Why a queued or waiting run stands still (contract 23.1). */
    waitingFor?: FlowWaitingFor;
    /** The definition the run executes: its version's, or its copy of the draft. */
    definition: FlowDefinition | null;
    /** True when a guard of another plugin hides what the run holds from this caller (input, outputs, variables, error texts). */
    dataHidden?: true;
}

/** The schema a manual trigger asks its input to fit: built from `params`, or the written `inputSchema`. */
export function manualInputSchema(definition: FlowDefinition): Record<string, unknown> | undefined {
    const trigger = definition.nodes.find((n) => n.id === TRIGGER_NODE_ID);
    if (trigger?.type !== 'trigger.manual') return undefined;
    const config = trigger.config as Record<string, unknown>;
    if (Array.isArray(config.params) && validateParameters(config.params, 'params').length === 0) return parametersToSchema(config.params as ParameterDefinition[]);
    return isObject(config.inputSchema) ? config.inputSchema : undefined;
}

const MANUAL_DEFINITION = (): FlowDefinition => ({ schema: 1, nodes: [{ id: TRIGGER_NODE_ID, type: 'trigger.manual', config: {} }], edges: [] });
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** JSON with sorted keys: structural comparison, the key order is not part of a definition. */
export function stable(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (isObject(value)) {
        return `{${Object.keys(value)
            .filter((k) => value[k] !== undefined)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

/** The columns a flow keeps of its trigger. */
export function triggerOf(definition: FlowDefinition): FlowTrigger {
    const node = definition.nodes.find((n) => n.id === TRIGGER_NODE_ID) ?? definition.nodes[0];
    const config = node?.config ?? {};
    const trigger: FlowTrigger = { type: node?.type ?? 'trigger.manual' };
    if (typeof config.event === 'string' && config.event) trigger.event = config.event;
    if (typeof config.filter === 'string' && config.filter) trigger.filter = config.filter;
    if (typeof config.cron === 'string' && config.cron) trigger.cron = config.cron;
    if (typeof config.timeZone === 'string' && config.timeZone) trigger.timeZone = config.timeZone;
    return trigger;
}

/** Who may start the flow: the definition's `runners`, null when it names nobody. */
export const runnersOf = (definition: FlowDefinition): FlowActors | null => (definition.runners && !actorsEmpty(definition.runners) ? definition.runners : null);

/** What the flow belongs to: the definition's `scope`, null when it has none (or a malformed one, which validation refuses). */
export const scopeOf = (definition: FlowDefinition): FlowScope | null => (definition.scope && !scopeProblem(definition.scope) ? { plugin: definition.scope.plugin, id: definition.scope.id } : null);

/** The limits of a definition as the columns keep them (defaults filled in). */
export function limitsOf(definition: FlowDefinition): FlowLimitColumns {
    const limits = definition.limits ?? {};
    return {
        maxConcurrentRuns: limits.maxConcurrentRuns ?? DEFAULT_LIMITS.maxConcurrentRuns,
        overlap: limits.overlap ?? DEFAULT_LIMITS.overlap,
        maxQueued: limits.maxQueued ?? DEFAULT_LIMITS.maxQueued,
    };
}

const RESERVED_NAMES = new Set(RESERVED_FLOW_NAMES);

/** Seconds `GET /flows/stats` is kept in the cache (contract 35.5). */
export const FLOW_STATS_CACHE_SECONDS = 10;

export class FlowsService {
    private readonly store: FlowsStore;
    private readonly registry: FlowStepRegistry;
    private readonly bus: IQdEventBus;
    /** The view of the cache namespace `flows.steps` (the plugin sets it): where the results kept by the `cache` option of steps live. */
    stepCache?: () => IQdCache | undefined;
    /** The server's cache, the namespace `flows` (given when the plugin is mounted): `GET /flows/stats` is kept in it (contract 35.5). */
    cache?: IQdCache;

    constructor(private readonly options: FlowsServiceOptions) {
        this.store = options.store;
        this.registry = options.registry;
        this.bus = qdEventBusWithSource(options.eventBus, 'flows');
    }

    /** Resolves when the flows store is opened and migrated; rejects when it failed to open. */
    async ready(): Promise<void> {
        await (this.options.ready?.() ?? Promise.resolve());
    }

    /** The names of the flows with these ids (what other plugins show: who did what, the members of a project); a flow that does not exist is left out. */
    async flowNames(ids: string[]): Promise<Record<string, string>> {
        const out: Record<string, string> = {};
        for (const id of new Set(ids)) {
            const flow = await this.store.getFlow(id);
            if (flow && flow.id === id) out[id] = flow.name;
        }
        return out;
    }

    /**
     * Ends the parked event waits of steps of `stepType` in the runs of a flow (a plugin took away what the wait stands on): each such run's step fails
     * with `error`, so the flow's own error handling applies, and its wait rows are dropped. `filter` judges a wait by `waitingFor.data`.
     */
    async failEventWaits(flowId: string, stepType: string, error: { code: string; message: string }, filter?: (wait: { type?: string; match?: Record<string, unknown> }) => boolean): Promise<number> {
        // The runs are collected first, then ended: each ended run leaves `waiting`, so reading pages while ending would skip some. A page is as many rows as the
        // store gives (`skip` moves by what came back), not a number this code assumes
        const candidates: Array<{ id: string; waitData?: Record<string, unknown> | null }> = [];
        for (let skip = 0; ; ) {
            const waiting = await this.store.listRuns({ flowId, status: 'waiting', waitingFor: ['event'], workerBefore: new Date().toISOString(), paging: { page: 1, size: 100, skip } });
            candidates.push(...waiting.items);
            skip += waiting.items.length;
            if (!waiting.items.length || skip >= waiting.total) break;
        }
        let ended = 0;
        for (const row of candidates) {
            if (filter && !filter((row.waitData ?? {}) as { type?: string; match?: Record<string, unknown> })) continue;
            const run = await this.store.getRun(row.id);
            const token = run?.state.tokens[0];
            if (!run || !token) continue;
            const definition = run.draftDefinition ?? (await this.store.getVersion(run.flowId, run.flowVersion))?.definition;
            if (definition?.nodes.find((n) => n.id === token.nodeId)?.type !== stepType) continue;
            if (await this.signal(run.id, token.nodeId, token.visit, { port: 'out', error })) {
                await this.store.deleteEventWaits({ runId: run.id, stepId: token.nodeId, tokenId: String(token.visit) });
                ended++;
            }
        }
        return ended;
    }

    registerStep(step: FlowStepType, pluginId: string): void {
        this.registry.register(step, pluginId);
    }

    stepCatalog(caller: FlowsCaller): FlowStepCatalogEntry[] {
        this.require(caller, FlowsPermissions.read);
        return this.registry.catalog();
    }

    // ------------------------------------------------------------------ helpers

    private nowDate(): Date {
        return (this.options.clock ?? (() => new Date()))();
    }

    private now(): string {
        return (this.options.clock ?? (() => new Date()))().toISOString();
    }

    private require(caller: FlowsCaller, permission: string): void {
        if (!caller.can(permission)) throw FlowsError.forbidden(permission);
    }

    private actor(caller: FlowsCaller): string {
        return caller.userName ?? caller.userId ?? 'system';
    }

    private async audit(event: string, caller: FlowsCaller, target: string, details: string, properties?: Record<string, unknown>): Promise<void> {
        if (!this.options.audit) return;
        try {
            const username = this.actor(caller);
            await this.options.audit({ event, username, actor: username, target, details, ...(properties ? { properties } : {}) });
        } catch (err) {
            this.options.logger?.warn(`flows: audit failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private async emit(type: string, flow: { id: string; name: string }, extra: Record<string, unknown> = {}): Promise<void> {
        // The results kept by the `cache` option of its steps go when a new version is published and when the flow is disabled or deleted (contract 35.6)
        if (type === 'flow:published' || type === 'flow:disabled' || type === 'flow:deleted') {
            try {
                await this.stepCache?.()?.deleteByTag(stepCacheTag(flow.id));
            } catch (err) {
                this.options.logger?.warn(`flows: dropping the cached results of flow ${flow.name} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        await this.bus.publish(type, { flowId: flow.id, name: flow.name, ...extra });
    }

    private paging(query: Record<string, unknown>): PageRequest {
        try {
            return pagingOf(query);
        } catch (err) {
            if (err instanceof PagingError) throw FlowsError.invalidField(err.field, err.message);
            throw err;
        }
    }

    private async load(idOrName: string): Promise<FlowRecord> {
        const flow = await this.store.getFlow(idOrName);
        if (!flow) throw FlowsError.notFound('flow');
        return flow;
    }

    private static isCode(flow: FlowRecord): boolean {
        return flow.origin === 'code';
    }

    private issuesOf(definition: FlowDefinition): FlowIssue[] {
        return validateDefinition(definition, this.registry, { hasPermission: (n) => this.options.permissions.has(n), commandPermissions: this.options.commandPermissions, reservedEventType: this.options.reservedEventType, eventTrigger: this.options.eventTrigger, maxRunDays: this.options.settings?.maxRunDays, cacheNamespaces: this.options.settings?.cacheNamespaces });
    }

    /** Matches a caller against actors (users, groups, a permission): set by the plugin, which knows the users' groups. */
    setActorMatcher(matcher: (caller: FlowsCaller, actors: FlowActors) => Promise<boolean>): void {
        this.actorMatcher = matcher;
    }

    private actorMatcher: (caller: FlowsCaller, actors: FlowActors) => Promise<boolean> = async (caller, actors) => !!actors.permission && caller.can(actors.permission);

    /** Whether the caller may start a flow by hand: `flows:run`, and when the flow names runners, one of them (or `flows:admin`). */
    async canRun(caller: FlowsCaller, runners: FlowActors | null): Promise<boolean> {
        if (!caller.can(FlowsPermissions.run)) return false;
        if (!runners || actorsEmpty(runners) || caller.can(FlowsPermissions.admin)) return true;
        return this.actorMatcher(caller, runners);
    }

    /** Whether the caller may start the flow by hand; undefined when there is no such flow. Jobs, custom actions and subflow steps are checked with this when they are saved. */
    async mayRun(caller: FlowsCaller, idOrName: string): Promise<boolean | undefined> {
        let flow: FlowRecord;
        try {
            flow = await this.load(idOrName);
        } catch {
            return undefined;
        }
        return this.canRun(caller, flow.runners);
    }

    /** The guards of other plugins may refuse to let the caller put this definition of the flow live (403 `forbidden`). */
    private async checkGuards(caller: FlowsCaller, flow: { id: string; name: string }, definition: FlowDefinition): Promise<void> {
        const refusal = await this.options.guards?.publishRefusal(caller, { id: flow.id, name: flow.name }, definition);
        if (refusal) throw new FlowsError(403, 'forbidden', refusal.message);
    }

    /** Whether a guard hides the data of this flow's runs from the caller (cached for one answer by `memo`). */
    private async dataHidden(caller: FlowsCaller, flow: { id: string; name: string }, memo?: Map<string, boolean>): Promise<boolean> {
        const guards = this.options.guards;
        if (!guards) return false;
        const known = memo?.get(flow.id);
        if (known !== undefined) return known;
        const hidden = await guards.hidden(caller, flow);
        memo?.set(flow.id, hidden);
        return hidden;
    }

    /** Saving a definition that starts other flows with `run_flow`: the saver may start each of them (a name written out; a template is only known at run time). */
    private async checkSubflowRunners(caller: FlowsCaller, definition: FlowDefinition): Promise<void> {
        for (const node of definition.nodes ?? []) {
            const name = node.type === 'control.subflow' ? node.config?.flow : undefined;
            if (typeof name !== 'string' || !name || name.includes('{{')) continue;
            if ((await this.mayRun(caller, name)) === false) throw FlowsError.runnerEscalation(name);
        }
    }

    /** The view of a flow with what the guards of other plugins add (warnings that need the flow's id) and its last trigger error: what every answer carrying `issues` returns. */
    private async viewOf(flow: FlowRecord): Promise<FlowView> {
        const view = this.view(flow);
        return { ...view, issues: [...view.issues, ...(await this.guardIssues(flow, flow.draft))] };
    }

    private view(flow: FlowRecord): FlowView {
        const { draft, draftRevision, lastTriggerError, ...row } = flow;
        const inputSchema = manualInputSchema(draft);
        return { ...this.titled(row), ...(inputSchema ? { inputSchema } : {}), definition: draft, draftRevision, issues: this.issuesOf(draft), ...(lastTriggerError ? { lastTriggerError } : {}) };
    }

    /** A row with the title of the source it comes from. */
    private titled<T extends { originSource: string | null }>(row: T): T & { originTitle?: string } {
        const title = row.originSource ? this.options.originTitle?.(row.originSource) : undefined;
        // A cleared trigger error is no key at all
        const { lastTriggerError, ...rest } = row as T & { lastTriggerError?: unknown };
        const plain = (lastTriggerError ? row : rest) as T;
        return title ? { ...plain, originTitle: title } : plain;
    }

    private static row(flow: FlowRecord): FlowListRow {
        const { draft: _draft, draftRevision: _revision, ...row } = flow;
        return row;
    }

    /** A definition from a request: an object that fits the size limits (its problems are reported by validation), canonicalized. */
    private definitionOf(raw: unknown): FlowDefinition {
        if (!isObject(raw) || raw.schema !== 1 || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
            throw FlowsError.invalidField('definition', 'definition must be an object { schema: 1, nodes, edges }');
        }
        if (raw.nodes.length > MAX_NODES || raw.edges.length > MAX_EDGES || Buffer.byteLength(JSON.stringify(raw)) > MAX_DEFINITION_BYTES) {
            throw FlowsError.invalidField('definition', `a flow has at most ${MAX_NODES} nodes, ${MAX_EDGES} edges and ${MAX_DEFINITION_BYTES / 1024} KB`);
        }
        return canonicalize(raw as unknown as FlowDefinition, this.registry);
    }

    /** The names of the secrets one step reads, by its settings. */
    private secretsOf(node: FlowDefinition['nodes'][number]): string[] {
        if (!this.registry.isAvailable(node.type)) return [];
        return secretNamesOf(this.registry.get(node.type)?.configSchema, isObject(node.config) ? node.config : {});
    }

    /**
     * A person who saves a definition may only keep a read of a secret they may not use themselves (their own view, rules for people included) where it was:
     * the same step (id and type) with every input of it unchanged (type, settings, policy; the name, place and lane of the step are not inputs). A read in a new
     * step, a step edited in any way, a moved or copied one is judged like a new read. Judged by the rules whether or not the secret exists; one message for every refusal.
     */
    private checkSecretUse(caller: FlowsCaller, definition: FlowDefinition, before?: FlowDefinition): void {
        const may = this.options.secretUse;
        if (!may || caller === SYSTEM_CALLER) return;
        const inputs = (node: FlowDefinition['nodes'][number]): string => stable({ type: node.type, config: node.config, policy: node.policy });
        const prior = new Map((before?.nodes ?? []).map((n) => [n.id, n]));
        for (const node of definition.nodes ?? []) {
            const refused = this.secretsOf(node).filter((name) => !may(caller, name));
            if (refused.length === 0) continue;
            const old = prior.get(node.id);
            if (old && old.type === node.type && inputs(old) === inputs(node)) continue;
            throw FlowsError.invalidField('definition', `${QD_SECRET_REFERENCE_REFUSAL}: ${refused[0]}`);
        }
    }

    private static checkName(name: unknown): string {
        // These would be shadowed by the routes of the API (`GET /flows/steps`, `/runs`, ...)
        if (typeof name === 'string' && RESERVED_NAMES.has(name)) throw FlowsError.invalidField('name', `${name} is a reserved name`);
        if (typeof name !== 'string' || !FLOW_NAME_PATTERN.test(name)) throw FlowsError.invalidField('name', 'name must start with a letter and have 1 to 60 lowercase letters, digits or hyphens');
        return name;
    }

    private static checkText(value: unknown, field: string, max: number): string | undefined {
        if (value === undefined) return undefined;
        if (typeof value !== 'string' || value.length > max) throw FlowsError.invalidField(field, `${field} must be text of at most ${max} characters`);
        return value;
    }

    /** True when the draft is not the published definition (or nothing is published). */
    private async changedFromPublished(flow: { id: string; publishedVersion: number | null }, draft: FlowDefinition): Promise<boolean> {
        if (flow.publishedVersion === null) return true;
        const published = await this.store.getVersion(flow.id, flow.publishedVersion);
        return !published || stable(published.definition) !== stable(draft);
    }

    // ------------------------------------------------------------------ flows

    /** The hash a recipe marker holds: of the draft as the plugin made it. */
    private static draftHash(draft: FlowDefinition): string {
        return createHash('sha256').update(JSON.stringify(draft)).digest('hex');
    }

    /** The marker of a flow a plugin makes from a recipe (`recipe` and its `params`), bound to the draft it made. */
    private static recipeOf(given: { recipe: string; params: Record<string, unknown> } | undefined, draft: FlowDefinition): FlowRecipe | undefined {
        return given && typeof given.recipe === 'string' ? { recipe: given.recipe, params: clone(given.params ?? {}), hash: FlowsService.draftHash(draft) } : undefined;
    }

    /** The marker after a save: the one given, else the old one while the draft is still what the recipe made, else none. */
    private static recipeKept(flow: FlowRecord, draft: FlowDefinition, given?: { recipe: string; params: Record<string, unknown> }): FlowRecipe | undefined {
        if (given) return FlowsService.recipeOf(given, draft);
        return flow.recipe && flow.recipe.hash === FlowsService.draftHash(draft) ? flow.recipe : undefined;
    }

    async list(caller: FlowsCaller, query: Record<string, unknown> = {}) {
        this.require(caller, FlowsPermissions.read);
        const paging = this.paging(query);
        let enabled: boolean | undefined;
        if (query.enabled !== undefined && query.enabled !== '') {
            if (query.enabled !== 'true' && query.enabled !== 'false' && typeof query.enabled !== 'boolean') throw FlowsError.invalidField('enabled', 'enabled must be true or false');
            enabled = query.enabled === true || query.enabled === 'true';
        }
        const q = typeof query.q === 'string' && query.q ? query.q : undefined;
        const origin = typeof query.origin === 'string' && query.origin ? query.origin : undefined;
        let scope: FlowScope | undefined;
        if (query.scope !== undefined && query.scope !== '') {
            const text = typeof query.scope === 'string' ? query.scope : '';
            const colon = text.indexOf(':');
            scope = colon > 0 ? { plugin: text.slice(0, colon), id: text.slice(colon + 1) } : undefined;
            if (!scope || scopeProblem(scope)) throw FlowsError.invalidField('scope', 'scope must be <plugin>:<id>');
        }
        const page = await this.store.listFlows({ q, enabled, origin, scope, paging });
        return { ...page, items: await Promise.all(page.items.map(async (row) => ({ ...this.titled(row), canRun: await this.canRun(caller, row.runners) }))) };
    }

    async get(caller: FlowsCaller, idOrName: string): Promise<FlowView> {
        this.require(caller, FlowsPermissions.read);
        const flow = await this.load(idOrName);
        return { ...(await this.viewOf(flow)), canRun: await this.canRun(caller, flow.runners) };
    }

    /** The warnings the guards of other plugins give a definition (a flow that is not a member of the project its trigger names, ...). */
    private async guardIssues(flow: { id: string; name: string } | undefined, definition: FlowDefinition): Promise<FlowIssue[]> {
        return (await this.options.guards?.issues(flow ?? {}, definition as never)) ?? [];
    }

    /** What `create` checks before it writes: the permission, the name, texts and definition, and the secrets the caller may use. Writes nothing. */
    async checkCreate(caller: FlowsCaller, body: { name?: unknown; title?: unknown; description?: unknown; definition?: unknown }): Promise<{ name: string; title: string; description: string; draft: FlowDefinition }> {
        this.require(caller, FlowsPermissions.edit);
        const name = FlowsService.checkName(body.name);
        const title = FlowsService.checkText(body.title, 'title', 200) ?? name;
        const description = FlowsService.checkText(body.description, 'description', 2000) ?? '';
        const draft = body.definition === undefined ? MANUAL_DEFINITION() : this.definitionOf(body.definition);
        this.checkSecretUse(caller, draft);
        return { name, title, description, draft };
    }

    async create(caller: FlowsCaller, body: { name?: unknown; title?: unknown; description?: unknown; definition?: unknown; recipe?: { recipe: string; params: Record<string, unknown> } }, options: { audit?: boolean } = {}): Promise<FlowView> {
        const { name, title, description, draft } = await this.checkCreate(caller, body);
        const now = this.now();
        const flow: FlowRecord = {
            id: randomUUID(),
            name,
            title,
            description,
            enabled: false,
            publishedVersion: null,
            hasDraftChanges: true,
            trigger: triggerOf(draft),
            limits: limitsOf(draft),
            runners: runnersOf(draft),
            scope: scopeOf(draft),
            origin: 'ui',
            originSource: null,
            originDetail: null,
            recipe: FlowsService.recipeOf(body.recipe, draft),
            contentHash: null,
            missing: false,
            enabledBySource: false,
            lastRun: null,
            createdAt: now,
            createdBy: this.actor(caller),
            updatedAt: now,
            updatedBy: this.actor(caller),
            draft,
            draftRevision: 1,
        };
        await this.insert(flow);
        if (options.audit !== false) await this.audit('flows.create', caller, `flow:${flow.name}`, `Created flow ${flow.name}`, { flowId: flow.id });
        await this.emit('flow:created', flow);
        return this.viewOf(flow);
    }

    private async insert(flow: FlowRecord): Promise<void> {
        try {
            await this.store.insertFlow(flow);
        } catch (err) {
            if (err instanceof FlowNameTakenError) throw FlowsError.nameTaken(flow.name);
            throw err;
        }
    }

    /** What `saveDraft` checks before it writes (the revision is compared with the stored one here and again, atomically, by the write). Writes nothing. */
    async checkSaveDraft(
        caller: FlowsCaller,
        idOrName: string,
        body: { title?: unknown; description?: unknown; definition?: unknown; expectedRevision?: unknown },
    ): Promise<{ flow: FlowRecord; expectedRevision: number; title: string | undefined; description: string | undefined; draft: FlowDefinition }> {
        this.require(caller, FlowsPermissions.edit);
        if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) {
            throw FlowsError.invalidField('expectedRevision', 'expectedRevision must be the draftRevision you loaded');
        }
        const title = FlowsService.checkText(body.title, 'title', 200);
        const description = FlowsService.checkText(body.description, 'description', 2000);
        const definition = body.definition === undefined ? undefined : this.definitionOf(body.definition);
        const flow = await this.load(idOrName);
        if (FlowsService.isCode(flow)) throw FlowsError.codeFlow();
        const draft = definition ?? flow.draft;
        if (definition) this.checkSecretUse(caller, definition, flow.draft);
        return { flow, expectedRevision: body.expectedRevision, title, description, draft };
    }

    async saveDraft(caller: FlowsCaller, idOrName: string, body: { title?: unknown; description?: unknown; definition?: unknown; expectedRevision?: unknown; recipe?: { recipe: string; params: Record<string, unknown> } }, options: { audit?: boolean } = {}): Promise<FlowView> {
        const { flow, expectedRevision, title, description, draft } = await this.checkSaveDraft(caller, idOrName, body);
        const next: FlowRecord = {
            ...flow,
            title: title ?? flow.title,
            description: description ?? flow.description,
            draft,
            recipe: FlowsService.recipeKept(flow, draft, body.recipe),
            hasDraftChanges: await this.changedFromPublished(flow, draft),
            // The trigger columns are those of the published version while there is one
            trigger: flow.publishedVersion === null ? triggerOf(draft) : flow.trigger,
            limits: flow.publishedVersion === null ? limitsOf(draft) : flow.limits,
            runners: flow.publishedVersion === null ? runnersOf(draft) : flow.runners,
            scope: scopeOf(draft),
            updatedAt: this.now(),
            updatedBy: this.actor(caller),
        };
        if (!(await this.store.updateFlow(next, expectedRevision))) {
            const current = await this.store.getFlow(flow.id);
            if (!current) throw FlowsError.notFound('flow');
            throw FlowsError.conflict(current.draftRevision);
        }
        if (options.audit !== false) await this.audit('flows.update', caller, `flow:${flow.name}`, `Updated the draft of flow ${flow.name}`, { flowId: flow.id });
        await this.emit('flow:updated', flow);
        return this.viewOf({ ...next, draftRevision: expectedRevision + 1 });
    }

    async remove(caller: FlowsCaller, idOrName: string, options: { force?: boolean } = {}): Promise<void> {
        this.require(caller, FlowsPermissions.edit);
        const flow = await this.load(idOrName);
        if (FlowsService.isCode(flow)) throw FlowsError.codeFlow();
        const unfinished = await this.store.unfinishedRunCount(flow.id);
        if (unfinished > 0) {
            if (!options.force) throw FlowsError.hasActiveRuns(unfinished);
            // Every active run, not the first page: each is cancelled and its open tasks closed (with their notifications) before the runs are deleted
            for (let page = 1; ; page++) {
                const active = await this.store.listRuns({ flowId: flow.id, status: [...ACTIVE_RUN_STATUSES], paging: { page, size: 100, skip: (page - 1) * 100 } });
                for (const run of active.items) {
                    await this.store.requestCancel(run.id);
                    await this.options.closeRunTasks?.(run.id);
                }
                if (page * 100 >= active.total) break;
            }
        }
        await this.store.deleteFlow(flow.id);
        await this.audit('flows.delete', caller, `flow:${flow.name}`, `Deleted flow ${flow.name}`, { flowId: flow.id, force: options.force === true });
        await this.emit('flow:deleted', flow);
    }

    async duplicate(caller: FlowsCaller, idOrName: string, body: { name?: unknown; title?: unknown }): Promise<FlowView> {
        this.require(caller, FlowsPermissions.edit);
        const name = FlowsService.checkName(body.name);
        const source = await this.load(idOrName);
        // A copy is a new flow: every read in it is judged like a new one
        this.checkSecretUse(caller, source.draft);
        const title = FlowsService.checkText(body.title, 'title', 200) ?? source.title;
        const now = this.now();
        const flow: FlowRecord = {
            ...source,
            id: randomUUID(),
            name,
            title,
            enabled: false,
            publishedVersion: null,
            hasDraftChanges: true,
            trigger: triggerOf(source.draft),
            limits: limitsOf(source.draft),
            runners: runnersOf(source.draft),
            scope: scopeOf(source.draft),
            origin: 'ui',
            originSource: null,
            originDetail: null,
            recipe: undefined,
            contentHash: null,
            missing: false,
            enabledBySource: false,
            lastRun: null,
            createdAt: now,
            createdBy: this.actor(caller),
            updatedAt: now,
            updatedBy: this.actor(caller),
            draft: clone(source.draft),
            draftRevision: 1,
        };
        await this.insert(flow);
        await this.audit('flows.create', caller, `flow:${flow.name}`, `Duplicated flow ${source.name} as ${flow.name}`, { flowId: flow.id, from: source.id });
        await this.emit('flow:created', flow);
        return this.viewOf(flow);
    }

    async validate(caller: FlowsCaller, idOrName: string, body: { definition?: unknown } = {}): Promise<{ valid: boolean; issues: FlowIssue[] }> {
        this.require(caller, FlowsPermissions.read);
        const flow = await this.load(idOrName);
        const definition = body.definition === undefined ? flow.draft : this.definitionOf(body.definition);
        const issues = this.issuesOf(definition);
        return { valid: isValid(issues), issues: [...issues, ...(await this.guardIssues(flow, definition))] };
    }

    // ------------------------------------------------------------------ versions and publishing

    /** What `publish` checks before it writes: the permission, a valid draft that differs from the published one, the permissions it lists, the subflow runners and the guards of other plugins. Writes nothing. */
    async checkPublish(caller: FlowsCaller, idOrName: string, body: { note?: unknown } = {}): Promise<{ flow: FlowRecord; note: string | undefined; issues: FlowIssue[] }> {
        this.require(caller, FlowsPermissions.publish);
        const note = FlowsService.checkText(body.note, 'note', 500);
        const flow = await this.load(idOrName);
        if (FlowsService.isCode(flow)) throw FlowsError.codeFlow();
        const issues = this.issuesOf(flow.draft);
        if (!isValid(issues)) throw FlowsError.invalidDefinition(issues);
        if (!(await this.changedFromPublished(flow, flow.draft))) throw FlowsError.nothingToPublish();
        const lacking = (flow.draft.permissions ?? []).filter((p) => !caller.can(p));
        if (lacking.length) throw FlowsError.permissionEscalation(lacking);
        await this.checkSubflowRunners(caller, flow.draft);
        await this.checkGuards(caller, flow, flow.draft);
        return { flow, note, issues };
    }

    /** The published version of a flow as a definition (undefined before the first publication). */
    async publishedDefinition(flow: { id: string; publishedVersion: number | null }): Promise<FlowDefinition | undefined> {
        return flow.publishedVersion === null ? undefined : (await this.store.getVersion(flow.id, flow.publishedVersion))?.definition;
    }

    async publish(caller: FlowsCaller, idOrName: string, body: { note?: unknown } = {}): Promise<{ version: number; issues: FlowIssue[] }> {
        const { flow, note, issues } = await this.checkPublish(caller, idOrName, body);
        const newest = (await this.store.listVersions(flow.id, { page: 1, size: 1, skip: 0 })).items[0];
        const version = Math.max(newest?.version ?? 0, flow.publishedVersion ?? 0) + 1;
        const now = this.now();
        await this.store.insertVersion({ flowId: flow.id, version, definition: clone(flow.draft), note: note ?? null, publishedAt: now, publishedBy: this.actor(caller) });
        await this.store.setFlowState(flow.id, { publishedVersion: version, draftChanged: false, trigger: triggerOf(flow.draft), limits: limitsOf(flow.draft), runners: runnersOf(flow.draft) }, { updatedAt: now, updatedBy: this.actor(caller) });
        await this.audit('flows.publish', caller, `flow:${flow.name}`, `Published version ${version} of flow ${flow.name}`, { flowId: flow.id, version });
        // A new version may fix what the trigger refused: the stored error goes (not an edit of the flow)
        await this.store.clearTriggerError([flow.id]);
        await this.emit('flow:published', flow, { version });
        return { version, issues: [...issues, ...(await this.guardIssues(flow, flow.draft))] };
    }

    async setEnabled(caller: FlowsCaller, idOrName: string, enabled: boolean): Promise<FlowListRow> {
        this.require(caller, FlowsPermissions.publish);
        const flow = await this.load(idOrName);
        if (FlowsService.isCode(flow) && flow.enabledBySource) throw FlowsError.codeFlow();
        if (enabled && flow.publishedVersion === null) throw FlowsError.notPublished();
        if (enabled) await this.checkGuards(caller, flow, (await this.store.getVersion(flow.id, flow.publishedVersion as number))?.definition ?? flow.draft);
        const now = this.now();
        await this.store.setFlowState(flow.id, { enabled }, { updatedAt: now, updatedBy: this.actor(caller) });
        await this.audit(enabled ? 'flows.enable' : 'flows.disable', caller, `flow:${flow.name}`, `${enabled ? 'Enabled' : 'Disabled'} flow ${flow.name}`, { flowId: flow.id });
        await this.emit(enabled ? 'flow:enabled' : 'flow:disabled', flow);
        return { ...FlowsService.row(flow), enabled, updatedAt: now, updatedBy: this.actor(caller) };
    }

    /**
     * Disables every enabled flow of a scope (what a plugin does when the thing the flows belong to is deleted); the flows stay, so they can be moved or read. A flow a
     * definition source switches by its file (`enabledBySource`) is left alone. Done by the plugin on its own account (`by` names who asked); answers how many were disabled.
     */
    /** What a flow belongs to (`{ plugin, id }`), or null: the site plugin's steps use it to keep a flow scoped to a site inside that site. */
    async scopeOf(idOrName: string, version?: number): Promise<FlowScope | null> {
        const flow = await this.store.getFlow(idOrName);
        if (!flow) return null;
        // a run of a published version is bound by the scope that version declares, not by the draft's
        if (version && version > 0) {
            const found = await this.store.getVersion(flow.id, version);
            if (found) return scopeOf(found.definition);
        }
        return flow.scope ?? null;
    }

    async disableScope(scope: FlowScope, by: string): Promise<number> {
        // The rows are collected first and changed after: paging a filtered list while its rows leave the filter would skip every other page
        const rows: FlowRecord[] = [];
        for (let page = 1; ; page++) {
            const found = await this.store.listFlows({ scope, enabled: true, paging: { page, size: 200, skip: (page - 1) * 200 } });
            rows.push(...(found.items as unknown as FlowRecord[]));
            if (page * 200 >= found.total) break;
        }
        let disabled = 0;
        for (const row of rows) {
            if ((row as unknown as { enabledBySource?: boolean }).enabledBySource) continue;
            await this.store.setFlowState(row.id, { enabled: false }, { updatedAt: this.now(), updatedBy: by });
            await this.audit('flows.disable', SYSTEM_CALLER, `flow:${row.name}`, `Disabled flow ${row.name}: ${scope.plugin} ${scope.id} was deleted`, { flowId: row.id, scope });
            await this.emit('flow:disabled', row);
            disabled++;
        }
        return disabled;
    }

    async versions(caller: FlowsCaller, idOrName: string, query: Record<string, unknown> = {}) {
        this.require(caller, FlowsPermissions.read);
        const flow = await this.load(idOrName);
        return this.store.listVersions(flow.id, this.paging(query));
    }

    async version(caller: FlowsCaller, idOrName: string, version: number) {
        this.require(caller, FlowsPermissions.read);
        const flow = await this.load(idOrName);
        const found = Number.isInteger(version) ? await this.store.getVersion(flow.id, version) : undefined;
        if (!found) throw FlowsError.notFound('version');
        return found;
    }

    async restore(caller: FlowsCaller, idOrName: string, version: number): Promise<FlowView> {
        this.require(caller, FlowsPermissions.edit);
        const flow = await this.load(idOrName);
        if (FlowsService.isCode(flow)) throw FlowsError.codeFlow();
        const found = Number.isInteger(version) ? await this.store.getVersion(flow.id, version) : undefined;
        if (!found) throw FlowsError.notFound('version');
        const draft = clone(found.definition);
        this.checkSecretUse(caller, draft, flow.draft);
        const next: FlowRecord = {
            ...flow,
            draft,
            recipe: FlowsService.recipeKept(flow, draft),
            hasDraftChanges: await this.changedFromPublished(flow, draft),
            trigger: flow.publishedVersion === null ? triggerOf(draft) : flow.trigger,
            limits: flow.publishedVersion === null ? limitsOf(draft) : flow.limits,
            runners: flow.publishedVersion === null ? runnersOf(draft) : flow.runners,
            scope: scopeOf(draft),
            updatedAt: this.now(),
            updatedBy: this.actor(caller),
        };
        if (!(await this.store.updateFlow(next, flow.draftRevision))) throw FlowsError.conflict((await this.store.getFlow(flow.id))?.draftRevision ?? flow.draftRevision);
        await this.audit('flows.restore', caller, `flow:${flow.name}`, `Restored version ${version} of flow ${flow.name} into the draft`, { flowId: flow.id, version });
        await this.emit('flow:updated', flow);
        return this.viewOf({ ...next, draftRevision: flow.draftRevision + 1 });
    }

    // ------------------------------------------------------------------ runs

    async startRun(
        idOrName: string,
        body: FlowStartBody = {},
        caller: FlowsCaller = SYSTEM_CALLER,
        origin: FlowRunOrigin = { kind: 'manual' },
    ): Promise<{ runId: string }> {
        this.require(caller, FlowsPermissions.run);
        const flow = await this.load(idOrName);
        let definition: FlowDefinition;
        let flowVersion: number;
        let draftCopy: FlowDefinition | null = null;
        if (body.version === 'draft') {
            this.require(caller, FlowsPermissions.edit);
            definition = flow.draft;
            flowVersion = 0;
            draftCopy = clone(flow.draft);
            // The draft runs with the permissions it declares: the caller must hold them all, as for publishing
            const lacking = (flow.draft.permissions ?? []).filter((p) => !caller.can(p));
            if (lacking.length) throw FlowsError.permissionEscalation(lacking);
            await this.checkSubflowRunners(caller, flow.draft);
            await this.checkGuards(caller, flow, flow.draft);
        } else if (body.version !== undefined) {
            const found = Number.isInteger(body.version) ? await this.store.getVersion(flow.id, body.version) : undefined;
            if (!found) throw FlowsError.notFound('version');
            definition = found.definition;
            flowVersion = found.version;
            // A version that is not the published one was not what the project's admin consented to: the same guard as for putting it live
            if (runNeedsPublishGuard({ version: found.version, publishedVersion: flow.publishedVersion })) await this.checkGuards(caller, flow, found.definition);
        } else {
            if (flow.publishedVersion === null) throw FlowsError.notPublished();
            const found = await this.store.getVersion(flow.id, flow.publishedVersion);
            if (!found) throw FlowsError.notPublished();
            definition = found.definition;
            flowVersion = found.version;
        }

        // Who may start it by hand: the runners of the latest published version, whatever version is run. Triggers start runs by themselves and are not checked; a job, a custom
        // action or a subflow step is checked when it is saved (`mayRun`), not here.
        if (origin.templatedName && flow.runners) throw new FlowsError(403, 'permission_denied', `${flow.name} limits who may start it; name it without a template`);
        const checkedAtSave = origin.kind === 'flow' || origin.checkedAtSave === true;
        if (!checkedAtSave && !(await this.canRun(caller, flow.runners))) throw FlowsError.notRunner();
        // A start from another run takes its input and trigger payload; the debug options are checked against the definition that runs
        let fromData: unknown;
        if (body.fromRun !== undefined) {
            if (typeof body.fromRun !== 'string' || !body.fromRun) throw FlowsError.invalidRequest('fromRun must be a run id');
            this.require(caller, FlowsPermissions.read);
            const from = await this.store.getRun(body.fromRun);
            if (!from) throw FlowsError.notFound('run');
            if (await this.dataHidden(caller, { id: from.flowId, name: from.flowName })) throw new FlowsError(403, 'forbidden', 'the data of that run is hidden from you');
            body = { ...body, input: from.input };
            fromData = (from.trigger as { data?: unknown } | null)?.data;
        }
        if (body.debug === true && body.version !== 'draft') await this.checkGuards(caller, flow, definition);
        const debug = await this.debugOptions(caller, body, definition);
        const triggerNode = definition.nodes.find((n) => n.id === TRIGGER_NODE_ID);
        const manual = triggerNode?.type === 'trigger.manual' ? triggerNode.config : undefined;
        const schema = isObject(manual?.inputSchema) ? manual!.inputSchema : undefined;
        let input: unknown = body.input === undefined ? {} : body.input;
        if (Array.isArray(manual?.params)) {
            // Parameters: the shared check, defaults applied, no value the list does not name
            try {
                input = checkParameterValues(manual!.params as ParameterDefinition[], body.input);
            } catch (err) {
                if (err instanceof ParameterValuesError) throw FlowsError.invalidInput(err.field || undefined, err.message);
                throw err;
            }
        } else if (schema) {
            const problem = checkInput(schema, input);
            if (problem) throw FlowsError.invalidInput(problem.field, problem.message);
        }

        // A subflow is started once: the child of a step visit has the key <parent run>:<step>:<visit>, so a step that runs again (a lost lease, a crash
        // before it parked, a retry) finds the child it already made
        const dedupKey = origin.kind === 'flow' ? `${origin.parent.runId}:${origin.parent.nodeId}:${origin.parent.visit}` : null;
        if (dedupKey) {
            const existing = await this.store.runIdOfDedupKey(dedupKey);
            if (existing) return { runId: existing };
        }
        // The published version's limits are columns of the flow; another version or the draft brings its own
        const limits = body.version === undefined ? flow.limits : limitsOf(definition);
        const unfinished = await this.store.unfinishedRunCount(flow.id);
        if (body.test === true) {
            // a test run is not counted against the flow's limits, and says so in its payload
            input = { ...(isObject(input) ? input : {}), test: true };
        } else if (limits.overlap === 'skip' && unfinished >= limits.maxConcurrentRuns) throw FlowsError.flowBusy(`the flow already has ${unfinished} unfinished run(s) (overlap: skip)`);
        if ((await this.store.queuedRunCount(flow.id)) >= limits.maxQueued) throw FlowsError.flowBusy(`the flow has ${limits.maxQueued} queued runs (maxQueued)`);

        const by = { userId: caller.userId ?? 'system', userName: caller.userName ?? caller.userId ?? 'system' };
        const run: FlowRunRecord = {
            id: randomUUID(),
            flowId: flow.id,
            flowName: flow.name,
            flowVersion,
            status: 'queued',
            error: null,
            correlationId: origin.kind === 'flow' ? origin.correlationId : randomUUID(),
            hops: origin.kind === 'flow' ? origin.hops : 0,
            cancelRequested: false,
            startedBy: by,
            createdAt: this.now(),
            startedAt: null,
            completedAt: null,
            trigger: { kind: origin.kind, input, data: fromData !== undefined ? fromData : input, by, ...(origin.kind === 'flow' ? { parent: origin.parent, wait: origin.wait } : {}) },
            input,
            state: { tokens: [{ id: randomUUID(), nodeId: TRIGGER_NODE_ID, visit: 1, attempt: 1 }], vars: clone(definition.variables ?? {}), steps: {}, visits: {}, stepCount: 0, ...(debug ? { debug } : {}) },
            ...(debug ? { debug: true } : {}),
            output: null,
            draftDefinition: draftCopy,
            dedupKey,
            wakeAt: null,
            claimToken: null,
            leaseUntil: null,
        };
        if (!(await this.store.insertRun(run))) {
            const existing = dedupKey ? await this.store.runIdOfDedupKey(dedupKey) : undefined;
            if (existing) return { runId: existing };
            throw FlowsError.flowBusy('the run could not be made');
        }
        await this.audit('flows.run', caller, `flow:${flow.name}`, `Started a run of flow ${flow.name}${flowVersion === 0 ? ' (draft)' : ` (version ${flowVersion})`}`, { flowId: flow.id, runId: run.id, version: flowVersion });
        this.options.onRunQueued?.();
        return { runId: run.id };
    }

    /** Checks the debug options of a start (23.3) and builds the state of a debug run; undefined for an ordinary run. */
    private async debugOptions(caller: FlowsCaller, body: FlowStartBody, definition: FlowDefinition): Promise<FlowDebugState | undefined> {
        const wants = body.pause !== undefined || body.breakpoints !== undefined || body.mocks !== undefined;
        if (!body.debug) {
            if (wants) throw FlowsError.invalidRequest('pause, breakpoints and mocks need debug: true');
            return undefined;
        }
        this.require(caller, FlowsPermissions.edit);
        if (body.pause !== undefined && body.pause !== 'first' && body.pause !== 'each') throw FlowsError.invalidRequest("pause must be 'first' or 'each'");
        const state: FlowDebugState = { ...(body.pause ? { pause: body.pause } : {}), breakpoints: [], mocks: {} };
        state.breakpoints = this.checkBreakpoints(body.breakpoints, definition);
        state.mocks = this.checkMocks(body.mocks, definition);
        return state;
    }

    private checkBreakpoints(value: unknown, definition: FlowDefinition): string[] {
        if (value === undefined) return [];
        if (!Array.isArray(value) || value.some((b) => typeof b !== 'string')) throw FlowsError.invalidRequest('breakpoints must be a list of step ids');
        const unknown = (value as string[]).filter((id) => !definition.nodes.some((n) => n.id === id));
        if (unknown.length) throw FlowsError.invalidRequest(`no step ${unknown.join(', ')} in the flow`);
        return [...new Set(value as string[])];
    }

    private checkMocks(value: unknown, definition: FlowDefinition): Record<string, { port: string; output?: unknown }> {
        if (value === undefined) return {};
        if (!isObject(value)) throw FlowsError.invalidRequest('mocks must be an object of step id to { port, output }');
        const out: Record<string, { port: string; output?: unknown }> = {};
        for (const [id, mock] of Object.entries(value)) {
            const node = definition.nodes.find((n) => n.id === id);
            if (!node) throw FlowsError.invalidRequest(`no step ${id} in the flow`);
            if (node.type.startsWith('trigger.') || node.type === 'control.end' || node.type === 'control.fail') throw FlowsError.invalidRequest(`${id} (${node.type}) cannot be mocked`);
            const m = isObject(mock) ? mock : undefined;
            const port = typeof m?.port === 'string' ? m.port : 'out';
            const ports = this.registry.nodePorts(node.type, node.config as Record<string, unknown>);
            if (!ports.includes(port)) throw FlowsError.invalidRequest(`${id} has no port ${port} (it has ${ports.join(', ')})`);
            out[id] = { port, ...(m && 'output' in m ? { output: m.output } : {}) };
        }
        return out;
    }

    /** The debugger's answer to a paused run (23.3): `step`, `continue` or `stop`, with the breakpoints and mocks that replace the run's. */
    async debugAction(caller: FlowsCaller, id: string, body: { action?: unknown; breakpoints?: unknown; mocks?: unknown }): Promise<{ runId: string; action: string }> {
        this.require(caller, FlowsPermissions.run);
        this.require(caller, FlowsPermissions.edit);
        const run = await this.loadRun(id);
        if (run.debug !== true) throw FlowsError.notDebug();
        const tok = run.state.tokens[0];
        if (run.status !== 'waiting' || !tok?.pause) throw FlowsError.notPaused();
        const action = body.action;
        if (action !== 'step' && action !== 'continue' && action !== 'stop') throw FlowsError.invalidRequest("action must be 'step', 'continue' or 'stop'");
        const definition = run.draftDefinition ?? (await this.store.getVersion(run.flowId, run.flowVersion))?.definition ?? { schema: 1 as const, nodes: [], edges: [] };
        const breakpoints = body.breakpoints === undefined ? undefined : this.checkBreakpoints(body.breakpoints, definition);
        const mocks = body.mocks === undefined ? undefined : this.checkMocks(body.mocks, definition);
        // Mocks steer what later steps read: the same guard as for a run that was not published as it is
        if (mocks && Object.keys(mocks).length) {
            const flow = await this.store.getFlow(run.flowId);
            if (flow) await this.checkGuards(caller, flow, definition);
        }
        const outcome = await this.store.signalRun(id, tok.nodeId, tok.visit, { port: 'out', output: { action, ...(breakpoints ? { breakpoints } : {}), ...(mocks ? { mocks } : {}) } }, this.now());
        if (outcome === 'not_waiting') throw FlowsError.notPaused();
        await this.audit('flows.run.debug', caller, `flow:${run.flowName}`, `Debugger ${action} on run ${id} of flow ${run.flowName}`, { flowId: run.flowId, runId: id, action });
        this.options.onRunQueued?.();
        return { runId: id, action };
    }

    async runs(caller: FlowsCaller, query: Record<string, unknown> = {}) {
        this.require(caller, FlowsPermissions.read);
        const paging = this.paging(query);
        let flowId: string | undefined;
        // A value that names no flow is used as a flow id: the runs of a deleted flow, or an empty page
        if (typeof query.flow === 'string' && query.flow) flowId = (await this.store.getFlow(query.flow))?.id ?? query.flow;
        let status: FlowRunStatus | FlowRunStatus[] | undefined;
        if (typeof query.status === 'string' && query.status) {
            const statuses = query.status.split(',') as FlowRunStatus[];
            const known: readonly string[] = [...ACTIVE_RUN_STATUSES, ...FINISHED_RUN_STATUSES];
            if (statuses.some((s) => !known.includes(s))) throw FlowsError.invalidField('status', `status must be one of ${known.join(', ')}`);
            status = statuses.length === 1 ? statuses[0] : statuses;
        }
        const time = (field: 'from' | 'to'): string | undefined => {
            const raw = query[field];
            if (raw === undefined || raw === '') return undefined;
            const date = typeof raw === 'string' ? new Date(raw) : new Date(NaN);
            if (Number.isNaN(date.getTime())) throw FlowsError.invalidField(field, `${field} must be an ISO date and time`);
            return date.toISOString();
        };
        const kinds = typeof query.waitingFor === 'string' && query.waitingFor ? query.waitingFor.split(',') : [];
        const known: readonly string[] = [...STORED_WAIT_KINDS, 'queue', 'worker'];
        if (kinds.some((k) => !known.includes(k))) throw FlowsError.invalidField('waitingFor', `waitingFor must be some of ${known.join(', ')}`);
        let waitingBefore: string | undefined;
        if (typeof query.waitingOver === 'string' && query.waitingOver) {
            const ms = parseDuration(query.waitingOver);
            if (ms === undefined) throw FlowsError.invalidField('waitingOver', 'waitingOver must be a duration such as 30m, 1h or 2d');
            waitingBefore = new Date(this.nowDate().getTime() - ms).toISOString();
        }
        const debugFilter = query.debug === 'true' || query.debug === true ? true : query.debug === 'false' || query.debug === false ? false : undefined;
        if (query.sort !== undefined && query.sort !== '' && query.sort !== 'waiting') throw FlowsError.invalidField('sort', 'sort must be waiting');
        // `queue` and `worker` are read from the queued runs inside the query, so `total` is right for paging
        const result = await this.store.listRuns({ flowId, status, from: time('from'), to: time('to'), waitingFor: kinds.length ? (kinds as FlowWaitKind[]) : undefined, workerBefore: new Date(this.nowDate().getTime() - WORKER_WAIT_MS).toISOString(), waitingBefore, debug: debugFilter, sort: query.sort === 'waiting' ? 'waiting' : undefined, paging });
        const active = await this.store.activeRunCounts([...new Set(result.items.filter((r) => r.status === 'queued').map((r) => r.flowId))]);
        const limits = new Map<string, number>();
        for (const id of active.keys()) limits.set(id, (await this.store.getFlow(id))?.limits.maxConcurrentRuns ?? Infinity);
        const ctx = { store: this.store, now: () => this.nowDate(), active, maxConcurrent: (id: string) => limits.get(id) ?? Infinity };
        const memo = new Map<string, boolean>();
        const items: Array<FlowRunListRow & { waitingFor?: FlowWaitingFor; dataHidden?: true }> = await Promise.all(
            result.items.map(async (r) => {
                const row = { ...r, ...(await waitingFor(r, ctx).then((w) => (w ? { waitingFor: w } : {}))) };
                return (await this.dataHidden(caller, { id: r.flowId, name: r.flowName }, memo)) ? hideListRow(row) : row;
            }),
        );
        return { items, total: result.total };
    }

    /** `GET /flows/stats` (contract 25.1): computed from the stored runs when asked. */
    async stats(caller: FlowsCaller, query: Record<string, unknown> = {}) {
        this.require(caller, FlowsPermissions.read);
        const raw = query.range == null || query.range === '' ? DEFAULT_FLOW_STATS_RANGE : query.range;
        if (typeof raw !== 'string' || !Object.prototype.hasOwnProperty.call(FLOW_STATS_RANGES, raw)) throw FlowsError.invalidField('range', `range must be one of ${Object.keys(FLOW_STATS_RANGES).join(', ')}`);
        const range = raw as FlowStatsRange;
        const cache = this.cache;
        if (!cache) return flowStats(this.store, range, this.nowDate());
        // The answer does not depend on the caller (only flows:read, checked above): one computation per range for 10 seconds, whichever copy and viewer asks;
        // its `to` and buckets are those of the computation that is kept. Nothing invalidates it: the time is the bound.
        const stats = await cache.getOrCreate(`stats:${range}`, () => flowStats(this.store, range, this.nowDate()), { ttl: FLOW_STATS_CACHE_SECONDS, tags: ['stats'] });
        // The text of the last error of a flow may hold what its run read: left out for a caller a guard keeps from that data
        const memo = new Map<string, boolean>();
        const failing = await Promise.all(stats.failing.map(async (f) => ((await this.dataHidden(caller, { id: f.flowId, name: f.flowName }, memo)) ? { ...f, lastError: null } : f)));
        return { ...stats, failing };
    }

    private async loadRun(id: string): Promise<FlowRunRecord> {
        const run = await this.store.getRun(id);
        if (!run) throw FlowsError.notFound('run');
        return run;
    }

    async run(caller: FlowsCaller, id: string): Promise<FlowRunView> {
        this.require(caller, FlowsPermissions.read);
        const { claimToken: _token, leaseUntil: _lease, draftDefinition, ...run } = await this.loadRun(id);
        const definition = draftDefinition ?? (await this.store.getVersion(run.flowId, run.flowVersion))?.definition ?? null;
        const active = run.status === 'queued' ? await this.store.activeRunCounts([run.flowId]) : undefined;
        const limit = run.status === 'queued' ? (await this.store.getFlow(run.flowId))?.limits.maxConcurrentRuns : undefined;
        const waiting = await waitingFor(run, { store: this.store, now: () => this.nowDate(), active, maxConcurrent: () => limit ?? Infinity }, true);
        const view = { ...run, definition, ...(waiting ? { waitingFor: waiting } : {}) };
        return (await this.dataHidden(caller, { id: run.flowId, name: run.flowName })) ? hideRun(view) : view;
    }

    /** Why a run failed or where it is stuck (23.4, `flows_run_explain`): status, what it waits for, the failing step with its error and rendered input, and the trace of a debug run. */
    async explainRun(caller: FlowsCaller, id: string): Promise<Record<string, unknown>> {
        const run = await this.run(caller, id);
        const rows: FlowRunStepRecord[] = [];
        for (let page = 1; page <= 10; page++) {
            const chunk = await this.store.listSteps(id, { page, size: 100, skip: (page - 1) * 100 });
            rows.push(...chunk.items);
            if (page * 100 >= chunk.total) break;
        }
        const failing = [...rows].reverse().find((r) => r.status === 'failed' || r.status === 'timed_out') ?? (run.error?.nodeId ? [...rows].reverse().find((r) => r.nodeId === run.error?.nodeId) : undefined);
        return {
            runId: run.id,
            flow: run.flowName,
            version: run.flowVersion,
            status: run.status,
            debug: run.debug === true,
            ...(run.waitingFor ? { waitingFor: run.waitingFor } : {}),
            ...(run.error ? { error: run.error } : {}),
            ...(run.dataHidden ? { dataHidden: true } : {}),
            ...(failing ? { failingStep: run.dataHidden ? { nodeId: failing.nodeId, type: failing.type, status: failing.status, attempt: failing.attempt, error: failing.error ? { code: failing.error.code, message: '[hidden]' } : null } : { nodeId: failing.nodeId, type: failing.type, status: failing.status, attempt: failing.attempt, error: failing.error, input: failing.input, output: failing.output } } : {}),
            steps: rows.map((r) => ({ nodeId: r.nodeId, visit: r.visit, status: r.status, port: r.port, ...(r.trace && !run.dataHidden ? { trace: r.trace } : {}) })),
        };
    }

    async steps(caller: FlowsCaller, id: string, query: Record<string, unknown> = {}) {
        this.require(caller, FlowsPermissions.read);
        const run = await this.loadRun(id);
        const page = await this.store.listSteps(id, this.paging(query));
        if (!(await this.dataHidden(caller, { id: run.flowId, name: run.flowName }))) return page;
        return { ...page, items: page.items.map(hideStep), dataHidden: true as const };
    }

    async cancel(caller: FlowsCaller, id: string): Promise<{ runId: string; cancelRequested: true }> {
        this.require(caller, FlowsPermissions.run);
        const run = await this.loadRun(id);
        if (!(await this.store.requestCancel(id))) throw FlowsError.notCancellable();
        await this.audit('flows.run.cancel', caller, `flow:${run.flowName}`, `Cancelled run ${id} of flow ${run.flowName}`, { flowId: run.flowId, runId: id });
        this.options.onRunQueued?.();
        return { runId: id, cancelRequested: true };
    }

    /**
     * Delivers a result to a run that waits for a signal at `nodeId` and `visit` (a step that answered `{ wait: { signal: true } }`):
     * the run is due at once and the node completes by `result.port`. For plugins and the tasks of people, not an API route.
     * True when it was delivered or kept for the step to take as it parks; false when the run is finished, gone, past that step or already signalled.
     */
    async signal(runId: string, nodeId: string, visit: number, result: FlowSignalResult): Promise<boolean> {
        const outcome = await this.store.signalRun(runId, nodeId, visit, result, this.now());
        if (outcome === 'delivered') this.options.onRunQueued?.();
        // `recorded`: the step has not parked yet; the store gives the signal to it as it parks
        return outcome !== 'not_waiting';
    }

    async retry(caller: FlowsCaller, id: string): Promise<{ runId: string }> {
        this.require(caller, FlowsPermissions.run);
        const run = await this.loadRun(id);
        if (run.status !== 'failed' && run.status !== 'timed_out') throw FlowsError.notRetryable();
        const flow = await this.store.getFlow(run.flowId);
        if (flow && !(await this.canRun(caller, flow.runners))) throw FlowsError.notRunner();
        const failedStep = (await this.store.stepsWithStatus(id, ['failed'])).pop();
        const nodeId = run.error?.nodeId ?? run.state.tokens[0]?.nodeId ?? failedStep?.nodeId;
        if (!nodeId) throw FlowsError.notRetryable();
        const steps = { ...run.state.steps };
        delete steps[nodeId];
        const state: FlowRunState = {
            ...clone(run.state),
            tokens: [{ id: randomUUID(), nodeId, visit: (run.state.visits[nodeId] ?? 0) + 1, attempt: 1 }],
            steps,
        };
        if (!(await this.store.retryRun(id, state))) throw FlowsError.notRetryable();
        await this.audit('flows.run.retry', caller, `flow:${run.flowName}`, `Retried run ${id} of flow ${run.flowName} from ${nodeId}`, { flowId: run.flowId, runId: id, nodeId });
        this.options.onRunQueued?.();
        return { runId: id };
    }

    /** Deletes finished runs older than `olderThanMs` (`flows runs prune`); returns how many. */
    async pruneRuns(caller: FlowsCaller, olderThanMs: number): Promise<{ removed: number }> {
        this.require(caller, FlowsPermissions.admin);
        if (!Number.isFinite(olderThanMs) || olderThanMs < 60_000) throw FlowsError.invalidField('older', 'older must be a duration of at least 1m');
        const before = new Date((this.options.clock ?? (() => new Date()))().getTime() - olderThanMs).toISOString();
        const removed = await this.store.pruneRuns(before);
        await this.audit('flows.runs.prune', caller, 'flows', `Pruned ${removed} finished run(s) older than ${before}`, { removed, before });
        return { removed };
    }

    /**
     * Waits until a run is finished (completed, failed, cancelled or timed_out), polling the store; resolves with the run
     * as `run()` shows it. Gives up with the run as it is after `timeoutMs` (default the setting maxRunSeconds) or when
     * `signal` aborts.
     */
    async waitForRun(caller: FlowsCaller, id: string, options: { timeoutMs?: number; signal?: AbortSignal; pollMs?: number } = {}): Promise<FlowRunView> {
        const limit = Date.now() + (options.timeoutMs ?? (this.options.settings?.maxRunSeconds ?? 86_400) * 1000);
        const poll = options.pollMs ?? 200;
        for (;;) {
            const run = await this.run(caller, id);
            if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status) || options.signal?.aborted || Date.now() >= limit) return run;
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, poll);
                timer.unref?.();
                options.signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
            });
        }
    }

    // ------------------------------------------------------------------ YAML

    private readYaml(yaml: unknown, defaults?: { name?: string; title?: string }) {
        if (typeof yaml !== 'string') throw FlowsError.invalidField('yaml', 'yaml must be text');
        return readFlowYaml(yaml, this.registry, {
            hasPermission: (n) => this.options.permissions.has(n),
            commandPermissions: this.options.commandPermissions,
            reservedEventType: this.options.reservedEventType,
            eventTrigger: this.options.eventTrigger,
            cacheNamespaces: () => this.options.settings?.cacheNamespaces ?? [],
            defaults,
        });
    }

    /** The reader's result for a text: the flows it gives and the problems with line and column. Writes nothing. */
    async yamlCheck(caller: FlowsCaller, body: { yaml?: unknown; defaults?: { name?: string; title?: string } }) {
        this.require(caller, FlowsPermissions.read);
        const defaults = isObject(body.defaults) ? { name: typeof body.defaults.name === 'string' ? body.defaults.name : undefined, title: typeof body.defaults.title === 'string' ? body.defaults.title : undefined } : undefined;
        const read = this.readYaml(body.yaml, defaults);
        return { ...read, flows: await Promise.all(read.flows.map(async (f) => ({ ...f, issues: this.mergeIssues(f.issues, await this.guardIssues(await this.store.getFlow(f.name), f.definition)) }))) };
    }

    private mergeIssues(a: FlowIssue[], b: FlowIssue[]): FlowIssue[] {
        const seen = new Set(a.map((i) => `${i.code}|${i.nodeId ?? ''}|${i.field ?? ''}`));
        return [...a, ...b.filter((i) => !seen.has(`${i.code}|${i.nodeId ?? ''}|${i.field ?? ''}`))];
    }

    /** YAML text of the given flows (`ids`: stored flows, by id or name) or of one definition given in the body. */
    async toYaml(caller: FlowsCaller, body: { ids?: unknown; name?: unknown; title?: unknown; description?: unknown; enabled?: unknown; definition?: unknown }): Promise<{ yaml: string }> {
        this.require(caller, FlowsPermissions.read);
        if (body.ids !== undefined) {
            if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.some((id) => typeof id !== 'string')) throw FlowsError.invalidField('ids', 'ids must be a list of flow ids or names');
            const flows = [];
            for (const id of body.ids as string[]) {
                const flow = await this.load(id);
                flows.push({ name: flow.name, title: flow.title, description: flow.description, enabled: flow.enabled, definition: flow.draft });
            }
            return { yaml: writeFlowYaml(flows, this.registry) };
        }
        const definition = this.definitionOf(body.definition);
        const name = typeof body.name === 'string' && body.name ? body.name : 'flow';
        const title = typeof body.title === 'string' && body.title ? body.title : name;
        const flow: { name: string; title: string; description?: string; enabled?: boolean; definition: FlowDefinition } = { name, title, definition };
        if (typeof body.description === 'string') flow.description = body.description;
        if (typeof body.enabled === 'boolean') flow.enabled = body.enabled;
        return { yaml: writeFlowYaml([flow], this.registry) };
    }

    /**
     * Imports every flow of a text, or none: the text is read (any problem is 400 `invalid_yaml` with `errors`), the names
     * are checked against the store, then the flows are written as drafts (disabled; `enabled: true` publishes and enables
     * them, with the publisher's permission check). `overwrite` replaces the draft of an existing flow of the Console; a
     * flow of a file or of code is never overwritten.
     */
    async importYaml(caller: FlowsCaller, body: { yaml?: unknown; overwrite?: unknown }): Promise<{ flows: Array<{ id: string; name: string; created: boolean; issues: FlowIssue[] }> }> {
        this.require(caller, FlowsPermissions.edit);
        const overwrite = body.overwrite === true;
        if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean') throw FlowsError.invalidField('overwrite', 'overwrite must be true or false');
        const read = this.readYaml(body.yaml);
        if (read.errors.length > 0) throw FlowsError.invalidYaml(read.errors satisfies FlowYamlError[]);
        if (read.flows.length === 0) throw FlowsError.invalidField('yaml', 'the text holds no flow');
        const seen = new Set<string>();
        const existing = new Map<string, FlowRecord>();
        for (const flow of read.flows) {
            if (seen.has(flow.name)) throw FlowsError.nameTaken(flow.name);
            seen.add(flow.name);
            const found = await this.store.getFlow(flow.name);
            if (found) {
                if (FlowsService.isCode(found)) throw FlowsError.codeFlow();
                if (!overwrite) throw FlowsError.nameTaken(flow.name);
                existing.set(flow.name, found);
            }
        }
        const publishing = read.flows.filter((f) => f.enabled === true);
        if (publishing.length > 0) {
            this.require(caller, FlowsPermissions.publish);
            for (const flow of publishing) {
                const lacking = (flow.definition.permissions ?? []).filter((p) => !caller.can(p));
                if (lacking.length) throw FlowsError.permissionEscalation(lacking);
                await this.checkSubflowRunners(caller, flow.definition);
            }
        }
        const result: Array<{ id: string; name: string; created: boolean; issues: FlowIssue[] }> = [];
        for (const flow of read.flows) {
            const before = existing.get(flow.name);
            let view: FlowView;
            if (before) {
                view = await this.saveDraft(caller, before.id, { title: flow.title, description: flow.description ?? '', definition: flow.definition, expectedRevision: before.draftRevision }, { audit: false });
            } else {
                view = await this.create(caller, { name: flow.name, title: flow.title, description: flow.description, definition: flow.definition }, { audit: false });
            }
            if (flow.enabled === true) {
                try {
                    await this.publish(caller, view.id, { note: 'Imported from YAML' });
                } catch (err) {
                    // an overwrite that changed nothing has nothing new to publish
                    if (!(err instanceof FlowsError && err.code === 'nothing_to_publish')) throw err;
                }
                await this.setEnabled(caller, view.id, true);
            }
            await this.audit('flows.import', caller, `flow:${flow.name}`, `${before ? 'Replaced the draft of' : 'Imported'} flow ${flow.name} from YAML`, { flowId: view.id, overwrite: !!before });
            result.push({ id: view.id, name: flow.name, created: !before, issues: view.issues });
        }
        return { flows: result };
    }

    // ------------------------------------------------------------------ for other plugins (runtime jobs)

    /** Evaluates an expression of the flows language against `context` (the jobs plugin's event filters). Throws on a bad expression. */
    evaluate(expression: string, context: unknown): unknown {
        return evaluateExpression(expression, context);
    }

    /** True when the expression of a filter is truthy for `context`. */
    matches(expression: string, context: unknown): boolean {
        return isTruthy(evaluateExpression(expression, context));
    }

    /** The problem of an expression's text, or undefined when it parses. */
    checkExpression(expression: string): string | undefined {
        return checkExpressionText(expression)?.message;
    }

    /** A step type of the registry as a job sees it: undefined for an unknown type. */
    stepKind(type: string): { title: string; available: boolean; ports: string[]; requiredPermissions: string[]; configSchema: Record<string, unknown> } | undefined {
        const entry = this.registry.catalog().find((e) => e.type === type);
        return entry ? { title: entry.title, available: entry.available, ports: [...entry.ports], requiredPermissions: [...entry.requiredPermissions], configSchema: entry.configSchema as Record<string, unknown> } : undefined;
    }

    /** The secrets a template may read and the function that masks them in text (a job run keeps its own scope). */
    secretScope(): { secrets: Record<string, unknown>; mask(text: string): string } {
        const masker = new SecretMasker();
        return { secrets: masker.reader(this.options.secrets), mask: (text) => masker.text(text) };
    }

    /** The problems of a step type's settings as written (a text with `{{ }}` is a template and is not checked until it is rendered). */
    /** Whether the HTTP step may call this address now: undefined, or why not (an `https` literal whose host passes `httpAllowedHosts`). The step checks again at run. */
    checkHttpTarget(url: string): string | undefined {
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return 'the address is not valid';
        }
        if (parsed.protocol !== 'https:') return 'the address must start with https://';
        const allowed = this.options.httpAllowedHosts?.() ?? [];
        return allowed.length && !hostAllowed(parsed.hostname, allowed) ? `the host ${parsed.hostname} is not one this server may call` : undefined;
    }

    checkStepConfig(type: string, config: Record<string, unknown>): Array<{ field: string; message: string }> {
        const step = this.registry.get(type);
        if (!step) return [];
        return checkConfig(step.configSchema, config).filter((i) => i.severity === 'error').map((i) => ({ field: i.field ?? '', message: i.message }));
    }

    /**
     * Runs one step type once, outside any flow, as `caller` (a job's identity): the type must be available and have the
     * port `out` only, the caller must hold its permissions, the settings are checked. Answers the step's output; a
     * failing step throws its {@link FlowStepError}.
     */
    async runStep(type: string, config: Record<string, unknown>, caller: { userId?: string; userName?: string; permissions?: string[] }, options: { signal?: AbortSignal; idempotencyKey?: string; label?: string; runId?: string } = {}): Promise<{ output: unknown }> {
        const step = this.registry.get(type);
        if (!step || !this.registry.isAvailable(type)) throw new FlowStepError('step_unavailable', `the step type ${type} is not available`);
        const ports = typeof step.ports === 'function' ? step.ports(config) : step.ports;
        if (!step.execute || /^(trigger|control)\./.test(type) || !ports.includes('out') || ports.some((p) => p !== 'out' && p !== 'error')) throw new FlowStepError('config_error', `${type} cannot run as a job (a job runs actions: the port out, and error)`);
        const held = caller.permissions ?? [];
        const missing = (step.requiredPermissions ?? []).filter((p) => !hasQdPermission(held, p));
        if (missing.length) throw new FlowStepError('permission_denied', `missing permission: ${missing.join(', ')}`);
        // The settings are rendered by now: what a template produced is data
        const problems = checkRenderedConfig(step.configSchema, config).filter((i) => i.severity === 'error');
        if (problems.length) throw new FlowStepError('config_error', problems[0].message);
        const name = caller.userName ?? caller.userId ?? 'job';
        const masker = new SecretMasker();
        const ctx: FlowStepContext = {
            secrets: masker.reader(this.options.secrets),
            config,
            context: { trigger: { kind: 'job', id: name }, steps: {}, vars: {}, run: { id: options.runId ?? options.label ?? name, correlationId: options.runId ?? options.label ?? name }, flow: { id: name, name, version: 0 } },
            idempotencyKey: options.idempotencyKey ?? `${name}:${randomUUID()}`,
            signal: options.signal ?? new AbortController().signal,
            caller: { userId: caller.userId ?? name, userName: name, permissions: held },
            logger: this.options.logger ?? { debug() {}, info() {}, warn() {}, error() {} },
            now: () => new Date(this.now()),
            flow: { id: name, name, version: 0 },
            runId: options.runId ?? options.label ?? name,
            nodeId: type,
        };
        let result: Awaited<ReturnType<NonNullable<typeof step.execute>>>;
        try {
            result = await step.execute(ctx);
        } catch (err) {
            // What a secret rendered into is masked before the failure reaches a log
            if (err instanceof FlowStepError) throw new FlowStepError(err.code, masker.text(err.message), err.output === undefined ? undefined : masker.value(err.output));
            throw err;
        }
        if ('port' in result) return { output: masker.value(result.output) };
        throw new FlowStepError('config_error', `${type} did not finish in one go`);
    }

    // ------------------------------------------------------------------ definition sources

    private sourcesPort?: FlowSourcesPort;

    setSources(port: FlowSourcesPort): void {
        this.sourcesPort = port;
    }

    /** The definition sources with their state (flows:admin). */
    listSources(caller: FlowsCaller): Array<Record<string, unknown>> {
        this.require(caller, FlowsPermissions.admin);
        return this.sourcesPort?.list() ?? [];
    }

    async reloadSource(caller: FlowsCaller, id: string): Promise<Record<string, unknown>> {
        this.require(caller, FlowsPermissions.admin);
        if (!this.sourcesPort) throw FlowsError.notFound('source');
        const info = await this.sourcesPort.reload(id);
        await this.audit('flows.source.reload', caller, `flows-source:${id}`, `Reloaded the flow definition source ${id}`, { source: id });
        return info;
    }

    /** Reads source text like the API does (the permission catalog and command permissions count as warnings). */
    readSourceText(text: string) {
        return this.readYaml(text);
    }

    /** The problems of a definition (a source checks its flows before applying them). */
    definitionIssues(definition: unknown): FlowIssue[] {
        return this.issuesOf(this.definitionOf(definition));
    }

    /** A flow by name, for a source's conflict checks (no permission: sources are the system). */
    async findForSource(name: string): Promise<{ origin: string; originSource: string | null; missing: boolean } | undefined> {
        const flow = await this.store.getFlow(name);
        return flow ? { origin: flow.origin, originSource: flow.originSource, missing: flow.missing } : undefined;
    }

    /** The names of the code flows a source owns (also those it no longer lists). */
    async sourceFlowNames(source: string): Promise<string[]> {
        const names: string[] = [];
        for (let page = 1; ; page++) {
            const rows = await this.store.listFlows({ origin: source, paging: { page, size: 200, skip: (page - 1) * 200 } });
            for (const row of rows.items) if (row.origin === 'code' && row.originSource === source) names.push(row.name);
            if (rows.items.length < 200) return names;
        }
    }

    /** Code flows whose source is not one of `known` and which are not yet marked missing (a source taken out of the configuration). */
    async orphanedSourceFlows(known: (source: string) => boolean): Promise<Array<{ name: string; originSource: string }>> {
        const found: Array<{ name: string; originSource: string }> = [];
        for (let page = 1; ; page++) {
            const rows = await this.store.listFlows({ origin: 'code', paging: { page, size: 200, skip: (page - 1) * 200 } });
            for (const row of rows.items) if (row.origin === 'code' && !row.missing && row.originSource && !known(row.originSource)) found.push({ name: row.name, originSource: row.originSource });
            if (rows.items.length < 200) return found;
        }
    }

    /**
     * Creates or updates the code flow of a source: a changed content hash publishes a new version (note `from <detail>`),
     * an unchanged one does nothing, a missing one that came back is restored. `enabled` follows the document when it has
     * the key (then the Console may not change it), else a new flow is enabled and an existing one keeps its state.
     */
    async applySourceFlow(input: SourceFlowInput): Promise<'created' | 'updated' | 'restored' | 'unchanged'> {
        const definition = this.definitionOf(input.definition);
        const existing = await this.store.getFlow(input.name);
        if (existing && existing.origin !== 'code') throw FlowsError.nameTaken(input.name);
        const now = this.now();
        const by = 'system';
        const enabledBySource = input.enabled !== undefined;
        const note = `from ${input.detail ?? 'code'}`;
        if (!existing) {
            const enabled = input.enabled ?? true;
            const flow: FlowRecord = {
                id: randomUUID(),
                name: input.name,
                title: input.title,
                description: input.description,
                enabled,
                publishedVersion: 1,
                hasDraftChanges: false,
                trigger: triggerOf(definition),
                limits: limitsOf(definition),
                runners: runnersOf(definition),
                scope: scopeOf(definition),
                origin: 'code',
                originSource: input.source,
                originDetail: input.detail,
                contentHash: input.hash,
                missing: false,
                enabledBySource,
                lastRun: null,
                createdAt: now,
                createdBy: by,
                updatedAt: now,
                updatedBy: by,
                draft: definition,
                draftRevision: 1,
            };
            await this.insert(flow);
            await this.store.insertVersion({ flowId: flow.id, version: 1, definition: clone(definition), note, publishedAt: now, publishedBy: by });
            await this.emit('flow:created', flow);
            await this.emit('flow:published', flow, { version: 1 });
            if (enabled) await this.emit('flow:enabled', flow);
            return 'created';
        }
        const restoring = existing.missing;
        const enabled = input.enabled ?? (restoring ? true : existing.enabled);
        const sameDetail = existing.originSource === input.source && existing.originDetail === input.detail;
        if (existing.contentHash === input.hash && !restoring && sameDetail) return 'unchanged';
        let version = existing.publishedVersion;
        if (existing.contentHash !== input.hash || existing.publishedVersion === null) {
            const next: FlowRecord = { ...existing, title: input.title, description: input.description, draft: definition, hasDraftChanges: false, updatedAt: now, updatedBy: by };
            if (!(await this.store.updateFlow(next, existing.draftRevision))) throw FlowsError.conflict((await this.store.getFlow(existing.id))?.draftRevision ?? existing.draftRevision);
            const newest = (await this.store.listVersions(existing.id, { page: 1, size: 1, skip: 0 })).items[0];
            version = Math.max(newest?.version ?? 0, existing.publishedVersion ?? 0) + 1;
            await this.store.insertVersion({ flowId: existing.id, version, definition: clone(definition), note, publishedAt: now, publishedBy: by });
        }
        await this.store.setFlowState(
            existing.id,
            { publishedVersion: version, draftChanged: false, trigger: triggerOf(definition), limits: limitsOf(definition), runners: runnersOf(definition), scope: scopeOf(definition), contentHash: input.hash, origin: 'code', originSource: input.source, originDetail: input.detail, missing: false, enabledBySource, enabled },
            { updatedAt: now, updatedBy: by },
        );
        if (version !== existing.publishedVersion) await this.emit('flow:published', existing, { version });
        if (enabled !== existing.enabled) await this.emit(enabled ? 'flow:enabled' : 'flow:disabled', existing);
        return restoring ? 'restored' : 'updated';
    }

    /** A flow a source no longer has: disabled and marked `missing`; its versions and runs stay. */
    async markSourceFlowsMissing(source: string, names: string[]): Promise<void> {
        const now = this.now();
        for (const name of names) {
            const flow = await this.store.getFlow(name);
            if (!flow || flow.origin !== 'code' || flow.originSource !== source || flow.missing) continue;
            await this.store.setFlowState(flow.id, { missing: true, enabled: false }, { updatedAt: now, updatedBy: 'system' });
            if (flow.enabled) await this.emit('flow:disabled', flow);
        }
    }

    /**
     * Imports a flow of a `seed` source once as a normal editable flow (origin `ui`, the source kept for information).
     * False when the name exists. A document that marks the flow enabled has it published and enabled.
     */
    async seedFlow(input: Omit<SourceFlowInput, 'hash'>): Promise<boolean> {
        const existing = await this.store.getFlow(input.name);
        if (existing) {
            // a code flow of this very source that the source gave up (its mode changed from code to seed): it becomes an editable flow
            if (existing.origin !== 'code' || existing.originSource !== input.source || !existing.missing) return false;
            await this.store.setFlowState(existing.id, { origin: 'ui', missing: false, enabledBySource: false, contentHash: null, originDetail: input.detail }, { updatedAt: this.now(), updatedBy: 'system' });
            return true;
        }
        const view = await this.create(SYSTEM_CALLER, { name: input.name, title: input.title, description: input.description, definition: input.definition }, { audit: false });
        await this.store.setFlowState(view.id, { originSource: input.source, originDetail: input.detail }, { updatedAt: this.now(), updatedBy: 'system' });
        if (input.enabled === true) {
            await this.publish(SYSTEM_CALLER, view.id, { note: `from ${input.detail ?? 'code'}` });
            await this.setEnabled(SYSTEM_CALLER, view.id, true);
        }
        return true;
    }

}
