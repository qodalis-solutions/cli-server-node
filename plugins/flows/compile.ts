import { evaluate, parseExpression, parseTemplate, renderCommandTemplate, toText, type FlowEvalOptions, type FlowExpressionNode } from './expression';
import {
    DEFAULT_LIMITS,
    DEFAULT_POLICY,
    TRIGGER_NODE_ID,
    defaultTimeout,
    parseDuration,
    type FlowDefinition,
    type FlowOnError,
    type FlowOverlap,
    type FlowRetryStrategy,
} from './model';
import type { FlowStepRegistry } from './steps/registry';

type Schema = Record<string, unknown> | undefined;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Renders one config value on a context. */
export type ConfigRenderer = (context: unknown, options?: FlowEvalOptions) => unknown;

export interface CompiledPolicy {
    retries: number;
    retryDelayMs: number;
    retryStrategy: FlowRetryStrategy;
    timeoutMs: number;
    onError: FlowOnError;
}

export interface CompiledNode {
    id: string;
    type: string;
    /** The node's config as written. */
    config: Record<string, unknown>;
    /** The type's `configSchema` when the type was registered while compiling. */
    schema: Record<string, unknown> | undefined;
    /** The type was registered and `inline` (pure) when compiled. */
    inline: boolean;
    policy: CompiledPolicy;
    /** Renders the config (templates and expressions parsed once); throws the text of a problem a parse found. */
    render: ConfigRenderer;
    /** For a `control.loop`: the nodes of its body (reachable from its `each` port without passing through the loop). */
    body?: ReadonlySet<string>;
}

export interface CompiledGraph {
    readonly definition: FlowDefinition;
    readonly nodes: ReadonlyMap<string, CompiledNode>;
    /** The node an edge from `nodeId` through `port` enters. */
    next(nodeId: string, port: string): string | undefined;
    readonly limits: { maxConcurrentRuns: number; overlap: FlowOverlap; maxQueued: number };
    readonly permissions: readonly string[];
    readonly variables: Readonly<Record<string, unknown>>;
}

function compileValue(value: unknown, schema: Schema): ConfigRenderer {
    if (typeof value === 'string') {
        // A verbatim field (the SQL of databases.query) is never a template: the text goes to the step as written
        if (schema?.verbatim === true) return () => value;
        if (schema?.format === 'expression') {
            if (value.trim() === '') return () => '';
            const node: FlowExpressionNode = parseExpression(value);
            return (context, options) => evaluate(node, context, options);
        }
        if (schema?.format === 'command') return (context, options) => renderCommandTemplate(value, context, options);
        const template = parseTemplate(value);
        if (template.parts.every((part) => 'text' in part)) {
            const text = template.parts.map((part) => (part as { text: string }).text).join('');
            return () => text;
        }
        const wantsText = schema?.type === 'string';
        if (template.single) {
            const node = (template.parts[0] as { node: FlowExpressionNode }).node;
            // A whole-value placeholder keeps its type, except in a text field, which takes the text of a number or flag
            return (context, options) => {
                const result = evaluate(node, context, options);
                return wantsText && (typeof result === 'number' || typeof result === 'boolean') ? toText(result) : result;
            };
        }
        return (context, options) => {
            let out = '';
            for (const part of template.parts) out += 'text' in part ? part.text : toText(evaluate(part.node, context, options));
            return out;
        };
    }
    if (Array.isArray(value)) {
        const items = isObject(schema?.items) ? (schema!.items as Record<string, unknown>) : undefined;
        const renderers = value.map((item) => compileValue(item, items));
        return (context, options) => renderers.map((render) => render(context, options));
    }
    if (isObject(value)) {
        const properties = isObject(schema?.properties) ? (schema!.properties as Record<string, Record<string, unknown>>) : {};
        const entries = Object.keys(value).map((key) => [key, compileValue(value[key], properties[key])] as const);
        return (context, options) => {
            const out: Record<string, unknown> = {};
            for (const [key, render] of entries) out[key] = render(context, options);
            return out;
        };
    }
    return () => value;
}

function compileNode(node: FlowDefinition['nodes'][number], hasErrorEdge: boolean, registry: FlowStepRegistry): CompiledNode {
    const step = registry.get(node.type);
    const schema = step?.configSchema as Record<string, unknown> | undefined;
    const config = isObject(node.config) ? node.config : {};
    let render: ConfigRenderer;
    try {
        render = compileValue(config, schema);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        render = () => {
            throw new Error(message);
        };
    }
    const policy = node.policy ?? {};
    return {
        id: node.id,
        type: node.type,
        config,
        schema,
        inline: step?.inline === true,
        policy: {
            retries: policy.retries ?? DEFAULT_POLICY.retries,
            retryDelayMs: parseDuration(policy.retryDelay ?? DEFAULT_POLICY.retryDelay) ?? 30_000,
            retryStrategy: policy.retryStrategy ?? DEFAULT_POLICY.retryStrategy,
            timeoutMs: parseDuration(policy.timeout ?? defaultTimeout(node.type)) ?? 300_000,
            onError: policy.onError ?? (hasErrorEdge ? 'branch' : 'fail'),
        },
        render,
    };
}

/**
 * The body of a loop: the nodes on a path that leaves its `each` port and comes back to the loop without passing through it (the nodes
 * reachable from `each` that can reach the loop). A token coming back from one of them continues the loop; from anywhere else it starts it over.
 */
function bodyOf(loopId: string, edges: ReadonlyMap<string, string>): ReadonlySet<string> {
    const forward = new Map<string, string[]>();
    const backward = new Map<string, string[]>();
    for (const [key, to] of edges) {
        const from = key.split('\u0000')[0];
        forward.set(from, [...(forward.get(from) ?? []), to]);
        backward.set(to, [...(backward.get(to) ?? []), from]);
    }
    const reach = (starts: string[], next: Map<string, string[]>): Set<string> => {
        const seen = new Set<string>();
        const queue = [...starts];
        while (queue.length) {
            const id = queue.shift()!;
            if (id === loopId || seen.has(id)) continue;
            seen.add(id);
            queue.push(...(next.get(id) ?? []));
        }
        return seen;
    };
    const each = edges.get(`${loopId}\u0000each`);
    const out = each ? reach([each], forward) : new Set<string>();
    const back = reach(backward.get(loopId) ?? [], backward);
    return new Set([...out].filter((id) => back.has(id)));
}

/** An immutable graph of a definition: adjacency by port, resolved step types, parsed templates and expressions, policy with defaults. */
export function compileDefinition(definition: FlowDefinition, registry: FlowStepRegistry): CompiledGraph {
    const edges = new Map<string, string>();
    const errorFrom = new Set<string>();
    for (const edge of definition.edges) {
        edges.set(`${edge.from}\u0000${edge.port}`, edge.to);
        if (edge.port === 'error') errorFrom.add(edge.from);
    }
    const nodes = new Map<string, CompiledNode>();
    for (const node of definition.nodes) {
        const compiled = compileNode(node, errorFrom.has(node.id), registry);
        if (node.type === 'control.loop') compiled.body = bodyOf(node.id, edges);
        nodes.set(node.id, compiled);
    }
    return Object.freeze({
        definition,
        nodes,
        next: (nodeId: string, port: string) => edges.get(`${nodeId}\u0000${port}`),
        limits: { ...DEFAULT_LIMITS, ...(definition.limits ?? {}) } as CompiledGraph['limits'],
        permissions: definition.permissions ?? [],
        variables: definition.variables ?? {},
    });
}

/** The compiled graphs by flow and version: the 200 most recently used; a draft run's graph is keyed by its run id. */
export class CompiledCache {
    private readonly graphs = new Map<string, CompiledGraph>();
    private readonly limitsByFlow = new Map<string, number>();
    /** How many definitions were compiled (tests count it). */
    compiles = 0;
    /** Reads that found a graph and reads that did not (the Cache tab). */
    hits = 0;
    misses = 0;

    constructor(
        private readonly registry: FlowStepRegistry,
        private readonly max = 200,
    ) {}

    static key(flowId: string, version: number, runId: string): string {
        return version === 0 ? `draft:${runId}` : `${flowId}:${version}`;
    }

    peek(key: string): CompiledGraph | undefined {
        const hit = this.graphs.get(key);
        if (hit) this.hits++;
        else this.misses++;
        if (hit) {
            this.graphs.delete(key);
            this.graphs.set(key, hit);
        }
        return hit;
    }

    compile(key: string, flowId: string, definition: FlowDefinition): CompiledGraph {
        const graph = compileDefinition(definition, this.registry);
        this.compiles++;
        this.graphs.set(key, graph);
        if (!key.startsWith('draft:')) this.limitsByFlow.set(flowId, graph.limits.maxConcurrentRuns);
        while (this.graphs.size > this.max) this.graphs.delete(this.graphs.keys().next().value as string);
        return graph;
    }

    /** Drops a graph (a draft run's, when the run ends). */
    drop(key: string): void {
        this.graphs.delete(key);
    }

    /** `maxConcurrentRuns` of the flow's newest compiled published version, else the default. */
    maxConcurrentRuns(flowId: string): number {
        return this.limitsByFlow.get(flowId) ?? DEFAULT_LIMITS.maxConcurrentRuns;
    }

    /** Drops every graph (an administrator cleared the cache; they compile again on use). */
    clear(): void {
        this.graphs.clear();
    }

    get size(): number {
        return this.graphs.size;
    }
}

export { TRIGGER_NODE_ID };
