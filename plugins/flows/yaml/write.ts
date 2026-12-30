import { taskPorts } from '../tasks/model';
import { TRIGGER_NODE_ID, canonicalActors, type FlowDefinition, type FlowEdge, type FlowNode } from '../model';
import type { FlowStepRegistry } from '../steps/registry';
import { isBuiltInType, portKeysOf, shortTypeName } from './names';
import { actorsEmpty, byCodeUnits, camelToSnake, emitYamlMap, writeYamlDocuments, type YamlOrdered } from '@qodalis/server-abstractions';

/** A flow as the writer takes it: the stored shape (the definition in canonical form). */
export interface FlowYamlInput {
    name: string;
    title: string;
    description?: string;
    enabled?: boolean;
    definition: FlowDefinition;
}

type Ordered = YamlOrdered;

/** The config keys of a type in the order of its schema, then the others by UTF-16 code units. */
function orderedConfig(type: string, config: Record<string, unknown>, registry?: FlowStepRegistry, skip: readonly string[] = []): Array<[string, unknown]> {
    const properties = registry?.get(type)?.configSchema?.properties;
    const known = properties && typeof properties === 'object' ? Object.keys(properties as Record<string, unknown>) : [];
    const keys = Object.keys(config).filter((k) => config[k] !== undefined && !skip.includes(k));
    const first = known.filter((k) => keys.includes(k));
    const rest = keys.filter((k) => !known.includes(k)).sort(byCodeUnits);
    return [...first, ...rest].map((k) => [k, k === 'cache' ? cacheForYaml(config[k]) : config[k]]);
}

/** The `cache` option of a step as written: `{ key, ttl_seconds }`. */
function cacheForYaml(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const { key, ttlSeconds, ...rest } = value as Record<string, unknown>;
    return { ...(key !== undefined ? { key } : {}), ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}), ...rest };
}

function target(edges: FlowEdge[], from: string, port: string): string | undefined {
    return edges.find((e) => e.from === from && e.port === port)?.to;
}

/** An outcome as written: name, title, style, the others by code units, then `next`. */
function outcomeMap(outcome: Record<string, unknown>, next: string): Ordered {
    const m: Ordered = new Map();
    const first = ['name', 'title', 'style'];
    for (const k of first) if (outcome[k] !== undefined) m.set(k, outcome[k]);
    for (const k of Object.keys(outcome).filter((k) => !first.includes(k) && k !== 'next' && outcome[k] !== undefined).sort(byCodeUnits)) m.set(k, outcome[k]);
    m.set('next', next);
    return m;
}

function stepMap(node: FlowNode, index: number, steps: FlowNode[], edges: FlowEdge[], registry?: FlowStepRegistry): Ordered {
    const m: Ordered = new Map();
    m.set('id', node.id);
    if (node.name !== undefined) m.set('name', node.name);
    if (node.lane !== undefined) m.set('lane', node.lane);
    m.set('type', shortTypeName(node.type));
    const config = node.config ?? {};
    const following = steps[index + 1]?.id;
    if (isBuiltInType(node.type)) {
        const skip = node.type === 'control.switch' ? ['cases'] : [];
        for (const [k, v] of orderedConfig(node.type, config, registry, skip)) m.set(camelToSnake(k), v);
    } else {
        const entries = orderedConfig(node.type, config, registry);
        if (entries.length > 0) m.set('with', new Map(entries));
    }
    if (node.type === 'control.if') {
        m.set('then', target(edges, node.id, 'true') ?? 'end');
        m.set('else', target(edges, node.id, 'false') ?? 'end');
    } else if (node.type === 'control.switch') {
        const cases = Array.isArray(config.cases) ? config.cases.map(String) : [];
        m.set('cases', new Map(cases.map((key) => [key, target(edges, node.id, `case:${key}`) ?? 'end'])));
        m.set('default', target(edges, node.id, 'default') ?? 'end');
    } else if (portKeysOf(node.type, registry?.has(node.type) ? registry.ports(node.type) : undefined)) {
        const keys = portKeysOf(node.type, registry?.has(node.type) ? registry.ports(node.type) : undefined)!;
        for (const o of keys.others) m.set(o.key, target(edges, node.id, o.port) ?? 'end');
        const next = target(edges, node.id, keys.primary.port);
        if (next !== undefined) {
            if (next !== following) m.set(keys.primary.key, next);
        } else if (following !== undefined) m.set(keys.primary.key, 'end');
    } else if (node.type === 'human.task') {
        const written = Array.isArray(config.outcomes) && config.outcomes.length > 0;
        if (written) {
            // The wiring is part of each outcome; the timeout port stays a step key
            m.set('outcomes', (config.outcomes as Array<Record<string, unknown>>).map((o) => outcomeMap(o, target(edges, node.id, String(o?.name)) ?? 'end')));
            if (taskPorts(config).includes('timeout')) m.set('timeout', target(edges, node.id, 'timeout') ?? 'end');
        } else for (const port of taskPorts(config)) m.set(port, target(edges, node.id, port) ?? 'end');
    } else if (node.type !== 'control.end' && node.type !== 'control.fail') {
        const next = target(edges, node.id, 'out');
        if (next !== undefined) {
            if (next !== following) m.set('next', next);
        } else if (following !== undefined) m.set('next', 'end');
    }
    const policy = node.policy;
    if (policy) {
        const retry: Ordered = new Map();
        if (policy.retries !== undefined) retry.set('times', policy.retries);
        if (policy.retryDelay !== undefined) retry.set('delay', policy.retryDelay);
        if (policy.retryStrategy !== undefined) retry.set('strategy', policy.retryStrategy);
        if (retry.size > 0) m.set('retry', retry);
        if (policy.timeout !== undefined && node.type !== 'human.task' && node.type !== 'control.waitForEvent') m.set('timeout', policy.timeout);
    }
    if (node.type !== 'control.end' && node.type !== 'control.fail') {
        const errorTarget = target(edges, node.id, 'error');
        if (policy?.onError === 'continue' || policy?.onError === 'fail') m.set('on_error', policy.onError);
        else if (errorTarget !== undefined) m.set('on_error', errorTarget);
    }
    return m;
}

function triggerMap(node: FlowNode, firstStep: string | undefined, edges: FlowEdge[], registry?: FlowStepRegistry): Ordered {
    const m: Ordered = new Map();
    m.set('type', shortTypeName(node.type));
    if (node.name !== undefined) m.set('name', node.name);
    if (node.lane !== undefined) m.set('lane', node.lane);
    for (const [k, v] of orderedConfig(node.type, node.config ?? {}, registry)) m.set(camelToSnake(k), v);
    const next = target(edges, node.id, 'out');
    if (next !== undefined) {
        if (next !== firstStep) m.set('next', next);
    } else if (firstStep !== undefined) m.set('next', 'end');
    return m;
}

function documentMap(flow: FlowYamlInput, registry?: FlowStepRegistry): Ordered {
    const definition = flow.definition;
    const doc: Ordered = new Map();
    doc.set('name', flow.name);
    doc.set('title', flow.title);
    if (flow.description) doc.set('description', flow.description);
    if (flow.enabled !== undefined) doc.set('enabled', flow.enabled);
    if (definition.permissions && definition.permissions.length > 0) doc.set('permissions', definition.permissions);
    if (definition.runners && !actorsEmpty(definition.runners)) doc.set('runners', canonicalActors(definition.runners));
    if (definition.scope && typeof definition.scope === 'object') doc.set('scope', new Map<string, unknown>([['plugin', definition.scope.plugin], ['id', definition.scope.id]]));
    if (definition.variables && Object.keys(definition.variables).length > 0) doc.set('variables', definition.variables);
    const limits = definition.limits;
    if (limits && Object.keys(limits).length > 0) {
        const m: Ordered = new Map();
        if (limits.maxConcurrentRuns !== undefined) m.set('max_concurrent_runs', limits.maxConcurrentRuns);
        if (limits.overlap !== undefined) m.set('overlap', limits.overlap);
        if (limits.maxQueued !== undefined) m.set('max_queued', limits.maxQueued);
        if (m.size > 0) doc.set('limits', m);
    }
    const nodes = definition.nodes ?? [];
    const edges = definition.edges ?? [];
    const trigger = nodes.find((n) => n.id === TRIGGER_NODE_ID);
    const steps = nodes.filter((n) => n !== trigger);
    if (trigger) doc.set('trigger', triggerMap(trigger, steps[0]?.id, edges, registry));
    doc.set('steps', steps.map((n, i) => stepMap(n, i, steps, edges, registry)));
    const positioned = nodes.filter((n) => n.position !== undefined && n.position !== null);
    if (positioned.length > 0) doc.set('layout', new Map(positioned.map((n) => [n.id, [n.position!.x, n.position!.y]])));
    return doc;
}

/**
 * Writes flows as YAML text: the server's own writer, so every server produces the same bytes (contract section 8,
 * "Writing"). Several flows are several documents separated by `---`. The registry gives the order of a type's settings
 * (its schema's); without it they are written by UTF-16 code units.
 */
export function writeFlowYaml(flows: FlowYamlInput[], registry?: FlowStepRegistry): string {
    return writeYamlDocuments(flows.map((flow) => documentMap(flow, registry)));
}
