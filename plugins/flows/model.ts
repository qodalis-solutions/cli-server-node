import { actorsEmpty, validateActors, type FlowActors, type FlowStepType } from '@qodalis/server-abstractions';
import type { FlowStepRegistry } from './steps/registry';

export type FlowRetryStrategy = 'fixed' | 'linear' | 'exponential';
export type FlowOnError = 'fail' | 'continue' | 'branch';
export type FlowOverlap = 'queue' | 'skip';

export interface FlowPolicy {
    retries?: number;
    retryDelay?: string;
    retryStrategy?: FlowRetryStrategy;
    timeout?: string;
    onError?: FlowOnError;
}

export interface FlowNode {
    id: string;
    type: string;
    /** Display name, at most 80 characters. */
    name?: string;
    config: Record<string, unknown>;
    position?: { x: number; y: number };
    /** The role that does the step (a short text): kept with the layout, no effect on a run. */
    lane?: string;
    policy?: FlowPolicy;
}

export interface FlowEdge {
    id: string;
    from: string;
    to: string;
    port: string;
}

export interface FlowLimits {
    maxConcurrentRuns?: number;
    overlap?: FlowOverlap;
    maxQueued?: number;
}

export interface FlowDefinition {
    schema: 1;
    nodes: FlowNode[];
    edges: FlowEdge[];
    variables?: Record<string, unknown>;
    permissions?: string[];
    limits?: FlowLimits;
    /** Who may start the flow by hand: empty means anyone with `flows:run`. */
    runners?: FlowActors;
    /** What the flow belongs to, for any plugin to use (`{ plugin: 'site', id: '<site id>' }`): listed and filtered by `GET /flows?scope=<plugin>:<id>`. Optional; no other meaning. */
    scope?: FlowScope;
}

/** The thing a flow belongs to: the id of a plugin and an id of that plugin's (a site). */
export interface FlowScope {
    plugin: string;
    id: string;
}

export interface FlowIssue {
    nodeId?: string;
    edgeId?: string;
    field?: string;
    code: string;
    message: string;
    severity: 'error' | 'warning';
}

export const TRIGGER_NODE_ID = 'trigger';
export const FLOW_NAME_PATTERN = /^[a-z][a-z0-9-]{0,59}$/;
/** Names a flow may not have: each is a route of the flows API (`/flows/<name>` would clash) or of the webhook address. */
export const RESERVED_FLOW_NAMES: readonly string[] = ['steps', 'runs', 'schema', 'yaml', 'import', 'sources', 'stats', 'actions', 'tasks', 'hooks', 'validate'];
export const SCOPE_PLUGIN_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
/** An id of a scope: 1 to 100 characters, no white space or control character. */
export const SCOPE_ID_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,100}$/;
export const NODE_ID_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

export const MAX_NODES = 200;
export const MAX_EDGES = 400;
/** The most bytes of a definition as JSON (256 KB). */
export const MAX_DEFINITION_BYTES = 256 * 1024;
export const MAX_NODE_NAME_LENGTH = 80;

export const DEFAULT_POLICY = { retries: 0, retryDelay: '30s', retryStrategy: 'fixed', timeout: '5m' } as const;
/** `action.http` times out sooner by default. */
export const DEFAULT_HTTP_TIMEOUT = '30s';
export const DEFAULT_LIMITS = { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 } as const;

export const RETRY_STRATEGIES: readonly string[] = ['fixed', 'linear', 'exponential'];
export const ON_ERROR_MODES: readonly string[] = ['fail', 'continue', 'branch'];
export const OVERLAPS: readonly string[] = ['queue', 'skip'];

/** The step's default `timeout` (a duration text). */
export function defaultTimeout(type: string): string {
    return type === 'action.http' ? DEFAULT_HTTP_TIMEOUT : DEFAULT_POLICY.timeout;
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;

/** `90s`, `5m`, `1.5h` (units ms, s, m, h, d) as milliseconds; undefined when it is not a duration. */
export function parseDuration(text: unknown): number | undefined {
    if (typeof text !== 'string') return undefined;
    const match = DURATION.exec(text);
    if (!match) return undefined;
    const value = Number(match[1]) * UNITS[match[2]];
    return Number.isFinite(value) ? value : undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

/** True when the registry says the type is a trigger. */
export function isTriggerType(registry: FlowStepRegistry, type: string): boolean {
    return registry.get(type)?.group === 'trigger';
}

/**
 * The definition in canonical form (what the server stores): the trigger node first, the other nodes as given; edges
 * ordered by the position of their `from` node, then by the order of its ports (`out`, `true`, `false`, the `case:`
 * ports in the order of `cases`, `default`, `error`), with the ids `e1`, `e2`, ...; defaults are not written (policy
 * members equal to their default, `variables` `{}`, `limits` members equal to the defaults, `permissions` `[]`; a node's
 * `name` and `position` when absent); `config` and `edges` are always there. Config values are kept as written. Does not
 * change its input; canonicalizing a canonical definition changes nothing.
 */
export function canonicalize(definition: FlowDefinition, registry: FlowStepRegistry): FlowDefinition {
    const source = clone(definition);
    const given = Array.isArray(source.nodes) ? source.nodes : [];
    const firstTrigger = given.findIndex((n) => isTriggerType(registry, n?.type));
    const triggerIndex = firstTrigger >= 0 ? firstTrigger : given.findIndex((n) => n?.id === TRIGGER_NODE_ID);
    const ordered = triggerIndex > 0 ? [given[triggerIndex], ...given.filter((_, i) => i !== triggerIndex)] : given;

    const edges = Array.isArray(source.edges) ? source.edges : [];
    const hasErrorEdge = new Set(edges.filter((e) => e?.port === 'error').map((e) => e.from));

    const nodes = ordered.map((node) => {
        const out: FlowNode = { id: node.id, type: node.type, config: isObject(node.config) ? node.config : {} };
        if (node.name !== undefined && node.name !== null) out.name = node.name;
        if (node.position !== undefined && node.position !== null) out.position = node.position;
        if (node.lane !== undefined && node.lane !== null) out.lane = node.lane;
        const policy = canonicalPolicy(node, hasErrorEdge.has(node.id));
        if (policy) out.policy = policy;
        return out;
    });

    const nodeIndex = new Map<string, number>();
    nodes.forEach((n, i) => {
        if (!nodeIndex.has(n.id)) nodeIndex.set(n.id, i);
    });
    const portRank = (edge: FlowEdge): number => {
        const node = nodes[nodeIndex.get(edge.from) ?? -1];
        const ports = node ? registry.nodePorts(node.type, node.config) : [];
        const rank = ports.indexOf(edge.port);
        return rank >= 0 ? rank : ports.length;
    };
    const sorted = edges
        .map((edge, position) => ({ edge, position }))
        .sort(
            (a, b) =>
                (nodeIndex.get(a.edge.from) ?? Number.MAX_SAFE_INTEGER) - (nodeIndex.get(b.edge.from) ?? Number.MAX_SAFE_INTEGER) ||
                portRank(a.edge) - portRank(b.edge) ||
                a.position - b.position,
        )
        .map(({ edge }, i): FlowEdge => ({ id: `e${i + 1}`, from: edge.from, to: edge.to, port: edge.port }));

    const result: FlowDefinition = { schema: 1, nodes, edges: sorted };
    if (isObject(source.variables) && Object.keys(source.variables).length > 0) result.variables = source.variables;
    if (Array.isArray(source.permissions) && source.permissions.length > 0) result.permissions = source.permissions;
    const limits = canonicalLimits(source.limits);
    if (limits) result.limits = limits;
    if (source.scope !== undefined && source.scope !== null) {
        // A malformed value is kept as written, so validation can name it
        result.scope = scopeProblem(source.scope) ? (source.scope as FlowScope) : { plugin: (source.scope as FlowScope).plugin, id: (source.scope as FlowScope).id };
    }
    if (source.runners !== undefined && source.runners !== null) {
        // A malformed value is kept as written, so validation can name it
        if (!isObject(source.runners) || validateActors(source.runners, 'runners').length > 0) result.runners = source.runners as FlowActors;
        else if (!actorsEmpty(source.runners as FlowActors)) result.runners = canonicalActors(source.runners as FlowActors);
    }
    return result;
}

/** Why a value is not a scope (`{ plugin, id }`, nothing else), or undefined. */
export function scopeProblem(scope: unknown): string | undefined {
    if (!isObject(scope)) return 'scope must be an object: plugin, id';
    const extra = Object.keys(scope).find((k) => k !== 'plugin' && k !== 'id');
    if (extra !== undefined) return `scope has an unknown key: ${extra}`;
    if (typeof scope.plugin !== 'string' || !SCOPE_PLUGIN_PATTERN.test(scope.plugin)) return 'scope.plugin must be a plugin id (a letter, then letters, digits and -, at most 40)';
    if (typeof scope.id !== 'string' || !SCOPE_ID_PATTERN.test(scope.id)) return 'scope.id must be 1 to 100 characters without white space';
    return undefined;
}

function canonicalPolicy(node: FlowNode, errorEdge: boolean): FlowPolicy | undefined {
    if (!isObject(node.policy)) return undefined;
    const policy = node.policy as FlowPolicy;
    const out: FlowPolicy = {};
    if (policy.retries !== undefined && policy.retries !== DEFAULT_POLICY.retries) out.retries = policy.retries;
    if (policy.retryDelay !== undefined && policy.retryDelay !== DEFAULT_POLICY.retryDelay) out.retryDelay = policy.retryDelay;
    if (policy.retryStrategy !== undefined && policy.retryStrategy !== DEFAULT_POLICY.retryStrategy) out.retryStrategy = policy.retryStrategy;
    if (policy.timeout !== undefined && policy.timeout !== defaultTimeout(node.type)) out.timeout = policy.timeout;
    if (policy.onError !== undefined && policy.onError !== (errorEdge ? 'branch' : 'fail')) out.onError = policy.onError;
    return Object.keys(out).length > 0 ? out : undefined;
}

function canonicalLimits(limits: unknown): FlowLimits | undefined {
    if (!isObject(limits)) return undefined;
    const out: FlowLimits = {};
    if (limits.maxConcurrentRuns !== undefined && limits.maxConcurrentRuns !== DEFAULT_LIMITS.maxConcurrentRuns) out.maxConcurrentRuns = limits.maxConcurrentRuns as number;
    if (limits.overlap !== undefined && limits.overlap !== DEFAULT_LIMITS.overlap) out.overlap = limits.overlap as FlowOverlap;
    if (limits.maxQueued !== undefined && limits.maxQueued !== DEFAULT_LIMITS.maxQueued) out.maxQueued = limits.maxQueued as number;
    return Object.keys(out).length > 0 ? out : undefined;
}

/** The step types, for code that only needs the contract's type name. */
export type { FlowStepType };

/** The actors with empty members dropped, in the order users, groups, permission. */
export function canonicalActors(actors: FlowActors): FlowActors {
    const out: FlowActors = {};
    if (Array.isArray(actors.users) && actors.users.length) out.users = actors.users;
    if (Array.isArray(actors.groups) && actors.groups.length) out.groups = actors.groups;
    if (typeof actors.permission === 'string' && actors.permission) out.permission = actors.permission;
    return out;
}
