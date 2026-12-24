import { TRIGGER_NODE_ID, type FlowDefinition, type FlowEdge, type FlowNode } from '../model';
import type { FlowStepRegistry } from '../steps/registry';
import { camelToSnake, isBuiltInType, shortTypeName } from './names';
import { doubleQuoted, isControl, needsQuotes } from './scalars';

/** A flow as the writer takes it: the stored shape (the definition in canonical form). */
export interface FlowYamlInput {
    name: string;
    title: string;
    description?: string;
    enabled?: boolean;
    definition: FlowDefinition;
}

type Ordered = Map<string, unknown>;
const isMapLike = (value: unknown): value is Ordered | Record<string, unknown> => value instanceof Map || (!!value && typeof value === 'object' && !Array.isArray(value));
const entriesOf = (value: Ordered | Record<string, unknown>): Array<[string, unknown]> => (value instanceof Map ? [...value.entries()] : Object.entries(value));
const isScalar = (value: unknown): boolean => value === null || value === undefined || typeof value !== 'object';

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function scalarText(value: unknown, inFlow = false): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    const s = String(value);
    return needsQuotes(s, inFlow) ? doubleQuoted(s) : s;
}

const keyText = (key: string): string => (needsQuotes(key) ? doubleQuoted(key) : key);

/** A string with newlines as a literal block's lines, or undefined when it has to be double-quoted (rule 6). */
function literalLines(s: string): { header: string; lines: string[] } | undefined {
    if (!s.includes('\n') || s.startsWith('\n') || s.endsWith('\n\n')) return undefined;
    for (const c of s) if (c !== '\n' && isControl(c)) return undefined;
    const keepsNewline = s.endsWith('\n');
    const lines = (keepsNewline ? s.slice(0, -1) : s).split('\n');
    if (lines.some((line) => line.startsWith(' ') || /\s$/.test(line))) return undefined;
    return { header: keepsNewline ? '|' : '|-', lines };
}

function emitMap(entries: Array<[string, unknown]>, indent: number, out: string[]): void {
    const pad = ' '.repeat(indent);
    for (const [key, value] of entries) {
        if (value === undefined) continue;
        const k = keyText(key);
        if (isMapLike(value)) {
            const children = entriesOf(value).filter(([, v]) => v !== undefined);
            if (children.length === 0) out.push(`${pad}${k}: {}`);
            else {
                out.push(`${pad}${k}:`);
                emitMap(children, indent + 2, out);
            }
        } else if (Array.isArray(value)) {
            if (value.length === 0) out.push(`${pad}${k}: []`);
            else if (value.every(isScalar)) out.push(`${pad}${k}: [${value.map((v) => scalarText(v, true)).join(', ')}]`);
            else {
                out.push(`${pad}${k}:`);
                emitSeq(value, indent + 2, out);
            }
        } else if (typeof value === 'string' && literalLines(value)) {
            const block = literalLines(value)!;
            out.push(`${pad}${k}: ${block.header}`);
            for (const line of block.lines) out.push(line === '' ? '' : `${pad}  ${line}`);
        } else out.push(`${pad}${k}: ${scalarText(value)}`);
    }
}

function emitSeq(items: unknown[], indent: number, out: string[]): void {
    const pad = ' '.repeat(indent);
    for (const item of items) {
        if (isMapLike(item)) {
            const children = entriesOf(item).filter(([, v]) => v !== undefined);
            if (children.length === 0) {
                out.push(`${pad}- {}`);
                continue;
            }
            const lines: string[] = [];
            emitMap(children, indent + 2, lines);
            lines[0] = `${pad}- ${lines[0].slice(indent + 2)}`;
            out.push(...lines);
        } else if (Array.isArray(item)) {
            if (item.length === 0) out.push(`${pad}- []`);
            else if (item.every(isScalar)) out.push(`${pad}- [${item.map((v) => scalarText(v, true)).join(', ')}]`);
            else {
                const lines: string[] = [];
                emitSeq(item, indent + 2, lines);
                lines[0] = `${pad}- ${lines[0].slice(indent + 2)}`;
                out.push(...lines);
            }
        } else out.push(`${pad}- ${scalarText(item)}`);
    }
}

/** The config keys of a type in the order of its schema, then the others by UTF-16 code units. */
function orderedConfig(type: string, config: Record<string, unknown>, registry?: FlowStepRegistry, skip: readonly string[] = []): Array<[string, unknown]> {
    const properties = registry?.get(type)?.configSchema?.properties;
    const known = properties && typeof properties === 'object' ? Object.keys(properties as Record<string, unknown>) : [];
    const keys = Object.keys(config).filter((k) => config[k] !== undefined && !skip.includes(k));
    const first = known.filter((k) => keys.includes(k));
    const rest = keys.filter((k) => !known.includes(k)).sort(byCodeUnits);
    return [...first, ...rest].map((k) => [k, config[k]]);
}

function target(edges: FlowEdge[], from: string, port: string): string | undefined {
    return edges.find((e) => e.from === from && e.port === port)?.to;
}

function stepMap(node: FlowNode, index: number, steps: FlowNode[], edges: FlowEdge[], registry?: FlowStepRegistry): Ordered {
    const m: Ordered = new Map();
    m.set('id', node.id);
    if (node.name !== undefined) m.set('name', node.name);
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
        if (policy.timeout !== undefined) m.set('timeout', policy.timeout);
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
    return flows
        .map((flow) => {
            const lines: string[] = [];
            emitMap([...documentMap(flow, registry).entries()], 0, lines);
            return `${lines.join('\n')}\n`;
        })
        .join('---\n');
}
