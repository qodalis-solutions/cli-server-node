import { LineCounter, isAlias, isMap, isScalar, isSeq, parseAllDocuments } from 'yaml';
import {
    FLOW_NAME_PATTERN,
    NODE_ID_PATTERN,
    TRIGGER_NODE_ID,
    canonicalize,
    type FlowDefinition,
    type FlowEdge,
    type FlowIssue,
    type FlowNode,
    type FlowPolicy,
} from '../model';
import type { FlowStepRegistry } from '../steps/registry';
import { validateDefinition, type FlowValidationContext } from '../validate';
import { DOCUMENT_KEYS, STEP_RESERVED_KEYS, camelToSnake, fullTypeName, isBuiltInType, snakeToCamel, wiringKeys } from './names';
import { resolvePlain } from './scalars';

/** One problem of a text: `line` and `column` count from 1 from the start of the whole text. */
export interface FlowYamlError {
    line: number;
    column: number;
    code: string;
    field?: string;
    message: string;
}

/** A flow read from YAML: the stored shape plus the line of its document and the warnings of its validation. */
export interface FlowYamlDocument {
    name: string;
    title: string;
    description?: string;
    enabled?: boolean;
    definition: FlowDefinition;
    line: number;
    issues: FlowIssue[];
}

export interface FlowYamlReadOptions {
    /** True when the permission catalog has the permission (default: every permission is known). */
    hasPermission?(name: string): boolean;
    /** What the command executor requires for a literal command line. */
    commandPermissions?(command: string): string[];
    /** The code view of one flow: a missing `name` and `title` keep these. */
    defaults?: { name?: string; title?: string };
}

export const MAX_YAML_BYTES = 256 * 1024;

type Pos = { line: number; column: number };
type YNode = any;

/** Where the parts of one step (or the trigger) are written, to point a validation issue at the right key. */
interface NodeSource {
    start: Pos;
    idKey: Pos;
    idValue?: Pos;
    typeKey?: Pos;
    keys: Map<string, Pos>;
    withKeys: Map<string, Pos>;
    retryKeys: Map<string, Pos>;
}

class Reader {
    readonly errors: FlowYamlError[] = [];
    private readonly lines = new LineCounter();
    private text = '';

    constructor(
        private readonly registry: FlowStepRegistry,
        private readonly options: FlowYamlReadOptions,
    ) {}

    read(source: string): { flows: FlowYamlDocument[] } {
        const flows: FlowYamlDocument[] = [];
        if (Buffer.byteLength(source, 'utf8') > MAX_YAML_BYTES) {
            this.error({ line: 1, column: 1 }, 'too_large', `a text is at most ${MAX_YAML_BYTES / 1024} KB`);
            return { flows };
        }
        this.text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
        const documents = parseAllDocuments(this.text, { lineCounter: this.lines, version: '1.2', schema: 'core', uniqueKeys: false, keepSourceTokens: true });
        for (const document of documents) {
            if (document.errors.length > 0) {
                const first = document.errors[0] as { linePos?: Array<{ line: number; col: number }>; message: string };
                const at = first.linePos?.[0];
                this.error(at ? { line: at.line, column: at.col } : { line: 1, column: 1 }, 'yaml_syntax', first.message.split('\n')[0]);
                continue;
            }
            if (document.contents === null || document.contents === undefined) continue;
            const before = this.errors.length;
            this.scan(document.contents);
            if (this.errors.length > before) continue;
            const flow = this.readDocument(document.contents);
            if (flow) flows.push(flow);
        }
        return { flows };
    }

    // ------------------------------------------------------------------------------------------------ positions

    private pos(offset: number): Pos {
        const p = this.lines.linePos(offset);
        return { line: p.line, column: p.col };
    }

    private at(node: YNode): Pos {
        return this.pos(Array.isArray(node?.range) ? node.range[0] : 0);
    }

    private error(at: Pos, code: string, message: string, field?: string): void {
        this.errors.push({ line: at.line, column: at.column, code, ...(field !== undefined ? { field } : {}), message });
    }

    // ------------------------------------------------------------------------------------------------ the tree

    /** Anchors, tags before a node: the offsets of their tokens, found by walking back from the node's start. */
    private propertyTokens(node: YNode): Array<{ offset: number; anchor: boolean }> {
        const out: Array<{ offset: number; anchor: boolean }> = [];
        let i = node.range[0];
        for (;;) {
            let end = i;
            while (end > 0 && /\s/.test(this.text[end - 1])) end--;
            let start = end;
            while (start > 0 && !/\s/.test(this.text[start - 1])) start--;
            const token = this.text.slice(start, end);
            if (token.startsWith('&')) out.push({ offset: start, anchor: true });
            else if (token.startsWith('!')) out.push({ offset: start, anchor: false });
            else break;
            i = start;
        }
        return out.reverse();
    }

    /** Anchors, aliases, tags, merge keys and duplicate keys: the faults that make a document unreadable by contract. */
    private scan(node: YNode): void {
        if (node === null || node === undefined) return;
        if (isAlias(node)) {
            this.error(this.at(node), 'yaml_unsupported', 'aliases are not supported');
            return;
        }
        if (node.anchor || node.tag) {
            for (const token of this.propertyTokens(node)) {
                if (token.anchor && node.anchor) this.error(this.pos(token.offset), 'yaml_unsupported', 'anchors are not supported');
                else if (!token.anchor && node.tag) this.error(this.pos(token.offset), 'yaml_unsupported', 'tags are not supported');
            }
        }
        if (isMap(node)) {
            const seen = new Set<string>();
            for (const pair of node.items as Array<{ key: YNode; value: YNode }>) {
                const key = pair.key;
                if (isScalar(key) && key.type === 'PLAIN' && String(key.source ?? key.value) === '<<') {
                    this.error(this.at(key), 'yaml_unsupported', 'merge keys are not supported');
                } else if (isScalar(key)) {
                    const text = this.keyText(key);
                    if (seen.has(text)) this.error(this.at(key), 'yaml_duplicate_key', `the key ${text} is written twice`);
                    seen.add(text);
                }
                this.scan(key);
                this.scan(pair.value);
            }
        } else if (isSeq(node)) for (const item of node.items) this.scan(item);
    }

    private keyText(key: YNode): string {
        return key.type === 'PLAIN' ? String(key.source ?? key.value) : String(key.value);
    }

    private entries(map: YNode): Array<{ key: string; keyNode: YNode; value: YNode }> {
        const out: Array<{ key: string; keyNode: YNode; value: YNode }> = [];
        for (const pair of map.items as Array<{ key: YNode; value: YNode }>) {
            if (!isScalar(pair.key)) {
                this.error(this.at(pair.key), 'invalid_type', 'a key must be text');
                continue;
            }
            out.push({ key: this.keyText(pair.key), keyNode: pair.key, value: pair.value });
        }
        return out;
    }

    /** A scalar's value by the reading rule; `undefined` (with an error) for `.inf` and `.nan`. */
    private scalarValue(node: YNode): { ok: boolean; value?: unknown } {
        if (node.type !== 'PLAIN') return { ok: true, value: String(node.value) };
        const resolved = resolvePlain(String(node.source ?? node.value ?? ''));
        if (resolved.kind === 'invalid') {
            this.error(this.at(node), 'invalid_type', '.inf and .nan are not allowed');
            return { ok: false };
        }
        return { ok: true, value: resolved.value };
    }

    /** Any value as JSON; `undefined` when a fault was reported. */
    private toJs(node: YNode): unknown {
        if (node === null || node === undefined) return null;
        if (isScalar(node)) {
            const r = this.scalarValue(node);
            return r.ok ? r.value : undefined;
        }
        if (isSeq(node)) {
            const out: unknown[] = [];
            for (const item of node.items) out.push(this.toJs(item));
            return out;
        }
        if (isMap(node)) {
            const out: Record<string, unknown> = {};
            for (const e of this.entries(node)) Object.defineProperty(out, e.key, { value: this.toJs(e.value), enumerable: true, writable: true, configurable: true });
            return out;
        }
        this.error(this.at(node), 'invalid_type', 'this value cannot be read');
        return undefined;
    }

    /** A text value: a scalar that is a string (quoted or not, by the reading rule); else `invalid_type`. */
    private text_(node: YNode, what: string): string | undefined {
        if (!isScalar(node)) {
            this.error(this.at(node), 'invalid_type', `${what} must be text`);
            return undefined;
        }
        const r = this.scalarValue(node);
        if (!r.ok) return undefined;
        if (typeof r.value !== 'string') {
            this.error(this.at(node), 'invalid_type', `${what} must be text`);
            return undefined;
        }
        return r.value;
    }

    private mapOf(node: YNode, what: string): YNode | undefined {
        if (isMap(node)) return node;
        this.error(this.at(node ?? { range: [0] }), 'invalid_type', `${what} must be a map`);
        return undefined;
    }

    private firstKey(map: YNode): Pos {
        const first = map.items?.[0]?.key;
        return first ? this.at(first) : this.at(map);
    }

    // ------------------------------------------------------------------------------------------------ a document

    private readDocument(root: YNode): FlowYamlDocument | undefined {
        if (!isMap(root)) {
            this.error(this.at(root), 'invalid_type', 'a flow is a map');
            return undefined;
        }
        const start = this.errors.length;
        const entries = this.entries(root);
        const stored = entries.find((e) => e.key === 'definition') && !entries.some((e) => e.key === 'trigger' || e.key === 'steps');
        const allowed = stored ? ['name', 'title', 'description', 'enabled', 'definition'] : [...DOCUMENT_KEYS];
        for (const e of entries) if (!allowed.includes(e.key)) this.error(this.at(e.keyNode), 'unknown_key', `${e.key} is not a key of a flow`);
        const get = (key: string) => entries.find((e) => e.key === key);
        const docStart = this.firstKey(root);

        let name: string | undefined = this.options.defaults?.name;
        let title: string | undefined = this.options.defaults?.title;
        let description: string | undefined;
        let enabled: boolean | undefined;
        const nameEntry = get('name');
        if (nameEntry) {
            const value = this.text_(nameEntry.value, 'name');
            if (value !== undefined) {
                name = value;
                if (!FLOW_NAME_PATTERN.test(value) || RESERVED.has(value)) this.error(this.at(nameEntry.value), 'invalid_field', `${value} is not a valid flow name (lower case letters, digits and -, starting with a letter, at most 60; not ${[...RESERVED].join(', ')})`, 'name');
            }
        } else if (name === undefined) this.error(docStart, 'missing_field', 'name is required', 'name');
        const titleEntry = get('title');
        if (titleEntry) title = this.text_(titleEntry.value, 'title') ?? title;
        const descriptionEntry = get('description');
        if (descriptionEntry) description = this.text_(descriptionEntry.value, 'description');
        const enabledEntry = get('enabled');
        if (enabledEntry) {
            const r = isScalar(enabledEntry.value) ? this.scalarValue(enabledEntry.value) : { ok: false };
            if (r.ok && typeof r.value === 'boolean') enabled = r.value;
            else if (!(isScalar(enabledEntry.value) && !r.ok)) this.error(this.at(enabledEntry.value), 'invalid_type', 'enabled must be true or false');
        }

        let built: { definition: FlowDefinition; sources: Map<string, NodeSource>; keys: Map<string, Pos>; limitsKeys: Map<string, Pos>; ids: Map<string, Pos[]> } | undefined;
        if (stored) built = this.readStored(get('definition')!);
        else built = this.readFlow(root, entries, docStart);
        if (this.errors.length > start || !built || name === undefined) return undefined;

        const definition = canonicalize(built.definition, this.registry);
        const context: FlowValidationContext = {
            hasPermission: (permission) => this.options.hasPermission?.(permission) ?? true,
            commandPermissions: this.options.commandPermissions,
        };
        const issues = validateDefinition(definition, this.registry, context);
        const warnings: FlowIssue[] = [];
        for (const issue of issues) {
            if (issue.severity === 'error') {
                const at = this.issuePosition(issue, built, definition, docStart);
                this.error(at, issue.code, issue.message, issue.field);
            } else warnings.push(issue);
        }
        if (this.errors.length > start) return undefined;
        const flow: FlowYamlDocument = { name, title: title ?? name, definition, line: docStart.line, issues: warnings };
        if (description !== undefined && description !== '') flow.description = description;
        if (enabled !== undefined) flow.enabled = enabled;
        return flow;
    }

    private readStored(entry: { value: YNode; keyNode: YNode }) {
        const value = this.toJs(entry.value);
        const keyPos = this.at(entry.keyNode);
        if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray((value as FlowDefinition).nodes) || !Array.isArray((value as FlowDefinition).edges)) {
            this.error(this.at(entry.value), 'invalid_type', 'definition must hold the lists nodes and edges');
            return undefined;
        }
        return { definition: value as FlowDefinition, sources: new Map<string, NodeSource>(), keys: new Map<string, Pos>(), limitsKeys: new Map<string, Pos>(), ids: new Map<string, Pos[]>(), stored: keyPos };
    }

    // ------------------------------------------------------------------------------------------------ the flow body

    private readFlow(root: YNode, entries: Array<{ key: string; keyNode: YNode; value: YNode }>, docStart: Pos) {
        const get = (key: string) => entries.find((e) => e.key === key);
        const keys = new Map<string, Pos>(entries.map((e) => [e.key, this.at(e.keyNode)]));
        const definition: FlowDefinition = { schema: 1, nodes: [], edges: [] };
        const sources = new Map<string, NodeSource>();
        const ids = new Map<string, Pos[]>();

        const permissions = get('permissions');
        if (permissions) {
            const value = this.toJs(permissions.value);
            if (!Array.isArray(value)) this.error(this.at(permissions.value), 'invalid_type', 'permissions must be a list');
            else definition.permissions = value as string[];
        }
        const variables = get('variables');
        if (variables) {
            if (!isMap(variables.value)) this.error(this.at(variables.value), 'invalid_type', 'variables must be a map');
            else definition.variables = this.toJs(variables.value) as Record<string, unknown>;
        }
        const limitsKeys = new Map<string, Pos>();
        const limits = get('limits');
        if (limits) {
            if (!isMap(limits.value)) this.error(this.at(limits.value), 'invalid_type', 'limits must be a map');
            else {
                const out: Record<string, unknown> = {};
                for (const e of this.entries(limits.value)) {
                    if (!['max_concurrent_runs', 'overlap', 'max_queued'].includes(e.key)) {
                        this.error(this.at(e.keyNode), 'unknown_key', `${e.key} is not a limit`);
                        continue;
                    }
                    limitsKeys.set(snakeToCamel(e.key), this.at(e.keyNode));
                    out[snakeToCamel(e.key)] = this.toJs(e.value);
                }
                definition.limits = out as FlowDefinition['limits'];
            }
        }

        // The steps' ids first, so every wiring target can be checked
        const stepList: Array<{ map: YNode; id?: string }> = [];
        const stepsEntry = get('steps');
        if (stepsEntry && stepsEntry.value !== null && stepsEntry.value !== undefined) {
            if (!isSeq(stepsEntry.value)) this.error(this.at(stepsEntry.value), 'invalid_type', 'steps must be a list');
            else {
                for (const item of stepsEntry.value.items) {
                    if (!isMap(item)) {
                        this.error(this.at(item), 'invalid_type', 'a step is a map');
                        continue;
                    }
                    stepList.push({ map: item });
                }
            }
        }
        const known = new Set<string>();
        for (const step of stepList) {
            const idEntry = this.entries(step.map).find((e) => e.key === 'id');
            if (idEntry && isScalar(idEntry.value)) {
                const r = this.scalarValue(idEntry.value);
                if (r.ok && typeof r.value === 'string') {
                    step.id = r.value;
                    known.add(r.value);
                }
            }
        }

        const trigger = get('trigger');
        if (!trigger) this.error(docStart, 'missing_field', 'trigger is required', 'trigger');
        else if (!isMap(trigger.value)) this.error(this.at(trigger.value), 'invalid_type', 'trigger must be a map');
        else {
            const read = this.readTrigger(trigger.value, known, stepList[0]?.id, definition.edges);
            if (read) {
                definition.nodes.push(read.node);
                sources.set(TRIGGER_NODE_ID, read.source);
            }
        }
        const usedIds = new Set<string>();
        stepList.forEach((step, index) => {
            const read = this.readStep(step.map, known, stepList[index + 1]?.id, definition.edges, usedIds);
            if (!read) return;
            definition.nodes.push(read.node);
            if (!sources.has(read.node.id)) sources.set(read.node.id, read.source);
            const list = ids.get(read.node.id) ?? [];
            list.push(read.source.idValue ?? read.source.idKey);
            ids.set(read.node.id, list);
        });

        const layout = get('layout');
        if (layout) {
            if (!isMap(layout.value)) this.error(this.at(layout.value), 'invalid_type', 'layout must be a map');
            else {
                const nodeIds = new Set([TRIGGER_NODE_ID, ...known]);
                for (const e of this.entries(layout.value)) {
                    if (!nodeIds.has(e.key)) {
                        this.error(this.at(e.keyNode), 'unknown_node', `layout names ${e.key}, which is not a step`);
                        continue;
                    }
                    const point = this.toJs(e.value);
                    const valid = Array.isArray(point) && point.length === 2 && point.every((n) => typeof n === 'number');
                    if (!valid) {
                        this.error(this.at(e.value), 'invalid_type', `the position of ${e.key} is [x, y]`);
                        continue;
                    }
                    const node = definition.nodes.find((n) => n.id === e.key);
                    if (node) node.position = { x: (point as number[])[0], y: (point as number[])[1] };
                }
            }
        }
        return { definition, sources, keys, limitsKeys, ids };
    }

    /** The edge a wiring value makes: a step id or `end` (no edge). */
    private target(node: YNode, known: Set<string>, what: string, allowEnd = true): string | undefined | null {
        if (!isScalar(node)) {
            this.error(this.at(node), 'invalid_type', `${what} must be a step id${allowEnd ? ' or end' : ''}`);
            return null;
        }
        const r = this.scalarValue(node);
        if (!r.ok) return null;
        if (typeof r.value !== 'string') {
            this.error(this.at(node), 'invalid_type', `${what} must be a step id${allowEnd ? ' or end' : ''}`);
            return null;
        }
        if (allowEnd && r.value === 'end') return undefined;
        if (!known.has(r.value)) {
            this.error(this.at(node), 'unknown_node', `${what} names ${r.value}, which is not a step`);
            return null;
        }
        return r.value;
    }

    private newSource(map: YNode, entries: Array<{ key: string; keyNode: YNode }>): NodeSource {
        return { start: this.firstKey(map), idKey: this.firstKey(map), keys: new Map(entries.map((e) => [e.key, this.at(e.keyNode)])), withKeys: new Map(), retryKeys: new Map() };
    }

    private readTrigger(map: YNode, known: Set<string>, first: string | undefined, edges: FlowEdge[]): { node: FlowNode; source: NodeSource } | undefined {
        const start = this.errors.length;
        const entries = this.entries(map);
        const source = this.newSource(map, entries);
        const typeEntry = entries.find((e) => e.key === 'type');
        if (!typeEntry) {
            this.error(this.firstKey(map), 'missing_field', 'trigger.type is required', 'trigger.type');
            return undefined;
        }
        const written = this.text_(typeEntry.value, 'type');
        if (written === undefined) return undefined;
        const type = fullTypeName(written, true);
        source.typeKey = this.at(typeEntry.keyNode);
        const builtIn = isBuiltInType(type);
        const properties = this.properties(type);
        const config: Record<string, unknown> = {};
        let next: string | undefined | null;
        let name: string | undefined;
        for (const e of entries) {
            if (e.key === 'type') continue;
            if (e.key === 'name') {
                name = this.text_(e.value, 'name');
                continue;
            }
            if (e.key === 'next') {
                next = this.target(e.value, known, 'next');
                continue;
            }
            const property = builtIn || !this.registry.has(type) ? this.propertyOf(properties, e.key, !this.registry.has(type)) : undefined;
            if (property === undefined) {
                this.error(this.at(e.keyNode), 'unknown_key', `${e.key} is not a setting of ${written}`);
                continue;
            }
            config[property] = this.toJs(e.value);
        }
        if (this.errors.length > start) return undefined;
        const node: FlowNode = { id: TRIGGER_NODE_ID, type, config };
        if (name !== undefined) node.name = name;
        const to = next === undefined && !entries.some((e) => e.key === 'next') ? first : (next ?? undefined);
        if (to) edges.push({ id: '', from: TRIGGER_NODE_ID, to, port: 'out' });
        return { node, source };
    }

    private properties(type: string): string[] {
        const p = this.registry.get(type)?.configSchema?.properties;
        return p && typeof p === 'object' ? Object.keys(p as Record<string, unknown>) : [];
    }

    /** The config key a written snake_case key stands for; for a type the registry does not know any key is accepted. */
    private propertyOf(properties: string[], key: string, lenient: boolean): string | undefined {
        const found = properties.find((p) => camelToSnake(p) === key);
        if (found !== undefined) return found;
        return lenient ? snakeToCamel(key) : undefined;
    }

    private readStep(map: YNode, known: Set<string>, following: string | undefined, edges: FlowEdge[], used: Set<string>): { node: FlowNode; source: NodeSource } | undefined {
        const start = this.errors.length;
        const entries = this.entries(map);
        const source = this.newSource(map, entries);
        const idEntry = entries.find((e) => e.key === 'id');
        const typeEntry = entries.find((e) => e.key === 'type');
        if (!idEntry) this.error(this.firstKey(map), 'missing_field', 'a step needs an id', 'id');
        if (!typeEntry) this.error(this.firstKey(map), 'missing_field', 'a step needs a type', 'type');
        if (!idEntry || !typeEntry) return undefined;
        const id = this.text_(idEntry.value, 'id');
        const written = this.text_(typeEntry.value, 'type');
        if (id === undefined || written === undefined) return undefined;
        source.idKey = this.at(idEntry.keyNode);
        source.idValue = this.at(idEntry.value);
        source.typeKey = this.at(typeEntry.keyNode);
        if (id === 'end' || id === TRIGGER_NODE_ID || !NODE_ID_PATTERN.test(id)) {
            this.error(this.at(idEntry.value), 'invalid_id', id === 'end' || id === TRIGGER_NODE_ID ? `${id} cannot be the id of a step` : `${id} is not a valid step id (lower case letters, digits and _, starting with a letter, at most 40)`, 'id');
            return undefined;
        }
        used.add(id);
        const type = fullTypeName(written);
        const builtIn = isBuiltInType(type);
        const properties = this.properties(type);
        const wiring = wiringKeys(type);
        const config: Record<string, unknown> = {};
        const policy: FlowPolicy = {};
        const stepEdges: Array<{ port: string; to: string | undefined }> = [];
        let name: string | undefined;
        let explicitNext: string | undefined | null = null;
        let hasNext = false;
        let onErrorTarget: string | undefined;
        for (const e of entries) {
            const key = e.key;
            if (key === 'id' || key === 'type') continue;
            if (key === 'name') {
                name = this.text_(e.value, 'name');
                continue;
            }
            if (key === 'with') {
                if (!isMap(e.value)) {
                    this.error(this.at(e.value), 'invalid_type', 'with must be a map');
                    continue;
                }
                for (const w of this.entries(e.value)) {
                    source.withKeys.set(w.key, this.at(w.keyNode));
                    config[w.key] = this.toJs(w.value);
                }
                continue;
            }
            if (key === 'retry') {
                if (!isMap(e.value)) {
                    this.error(this.at(e.value), 'invalid_type', 'retry must be a map');
                    continue;
                }
                for (const r of this.entries(e.value)) {
                    const field = ({ times: 'retries', delay: 'retryDelay', strategy: 'retryStrategy' } as Record<string, keyof FlowPolicy>)[r.key];
                    if (!field) {
                        this.error(this.at(r.keyNode), 'unknown_key', `${r.key} is not a retry setting (times, delay, strategy)`);
                        continue;
                    }
                    source.retryKeys.set(r.key, this.at(r.keyNode));
                    (policy as Record<string, unknown>)[field] = this.toJs(r.value);
                }
                continue;
            }
            if (key === 'timeout') {
                policy.timeout = this.toJs(e.value) as string;
                continue;
            }
            if (STEP_RESERVED_KEYS.includes(key) && key !== 'cases' && key !== 'default') {
                if (!wiring.includes(key)) {
                    this.error(this.at(e.keyNode), 'unknown_key', `${key} is not a key of ${written}`);
                    continue;
                }
                if (key === 'next') {
                    hasNext = true;
                    explicitNext = this.target(e.value, known, 'next');
                } else if (key === 'then' || key === 'else') {
                    const to = this.target(e.value, known, key);
                    if (to !== null) stepEdges.push({ port: key === 'then' ? 'true' : 'false', to });
                } else if (key === 'on_error') {
                    const value = isScalar(e.value) ? this.scalarValue(e.value) : { ok: false };
                    if (value.ok && (value.value === 'continue' || value.value === 'fail')) policy.onError = value.value;
                    else {
                        const to = this.target(e.value, known, 'on_error', false);
                        if (typeof to === 'string') {
                            onErrorTarget = to;
                            policy.onError = 'branch';
                        }
                    }
                }
                continue;
            }
            if (key === 'cases' && type === 'control.switch') {
                if (!isMap(e.value)) {
                    this.error(this.at(e.value), 'invalid_type', 'cases must be a map of case: step');
                    continue;
                }
                const cases: string[] = [];
                for (const c of this.entries(e.value)) {
                    cases.push(c.key);
                    const to = this.target(c.value, known, `case ${c.key}`);
                    if (to !== null) stepEdges.push({ port: `case:${c.key}`, to });
                }
                config.cases = cases;
                continue;
            }
            if (key === 'default' && type === 'control.switch') {
                const to = this.target(e.value, known, 'default');
                if (to !== null) stepEdges.push({ port: 'default', to });
                continue;
            }
            const property = builtIn ? this.propertyOf(properties, key, false) : undefined;
            if (property === undefined) {
                this.error(this.at(e.keyNode), 'unknown_key', `${key} is not a setting of ${written}${builtIn ? '' : ' (settings of this step go under with)'}`);
                continue;
            }
            config[property] = this.toJs(e.value);
        }
        if (this.errors.length > start) return undefined;
        if (wiring.includes('next')) {
            const to = hasNext ? (explicitNext ?? undefined) : following;
            if (to) stepEdges.push({ port: 'out', to });
        }
        if (onErrorTarget) stepEdges.push({ port: 'error', to: onErrorTarget });
        for (const edge of stepEdges) if (edge.to) edges.push({ id: '', from: id, to: edge.to, port: edge.port });
        const node: FlowNode = { id, type, config };
        if (name !== undefined) node.name = name;
        if (Object.keys(policy).length > 0) node.policy = policy;
        return { node, source };
    }

    // ------------------------------------------------------------------------------------------------ issue positions

    private issuePosition(issue: FlowIssue, built: { sources: Map<string, NodeSource>; keys: Map<string, Pos>; limitsKeys: Map<string, Pos>; ids: Map<string, Pos[]> } & { stored?: Pos }, definition: FlowDefinition, docStart: Pos): Pos {
        const whole: Pos = built.stored ?? { line: 1, column: 1 };
        let nodeId = issue.nodeId;
        if (nodeId === undefined && issue.edgeId !== undefined) nodeId = definition.edges.find((e) => e.id === issue.edgeId)?.from;
        const field = issue.field;
        if (nodeId === undefined) {
            if (field === undefined) return whole;
            if (field === 'permissions' || field === 'variables') return built.keys.get(field) ?? whole;
            if (field.startsWith('limits.')) return built.limitsKeys.get(field.slice(7)) ?? built.keys.get('limits') ?? whole;
            return whole;
        }
        const source = built.sources.get(nodeId);
        if (!source) return built.stored ?? docStart;
        if (issue.code === 'duplicate_id') {
            const all = built.ids.get(nodeId);
            if (all && all.length > 1) return all[all.length - 1];
        }
        if (issue.code === 'unknown_type' && source.typeKey) return source.typeKey;
        if (field === undefined) return source.idKey;
        if (field === 'permissions') return built.keys.get('permissions') ?? source.idKey;
        if (field === 'name') return source.keys.get('name') ?? source.idKey;
        if (field.startsWith('policy.')) {
            const member = field.slice(7);
            const retry: Record<string, string> = { retries: 'times', retryDelay: 'delay', retryStrategy: 'strategy' };
            if (retry[member]) return source.retryKeys.get(retry[member]) ?? source.idKey;
            if (member === 'timeout') return source.keys.get('timeout') ?? source.idKey;
            if (member === 'onError') return source.keys.get('on_error') ?? source.idKey;
        }
        const top = field.split('.')[0];
        return source.keys.get(camelToSnake(top)) ?? source.withKeys.get(top) ?? source.idKey;
    }
}

const RESERVED = new Set(['steps', 'runs', 'schema', 'yaml', 'import', 'sources']);

/**
 * Reads YAML (or JSON) into flows (contract section 8, "Reading"): `flows` with their definitions in canonical form
 * and `errors` with line and column. A document with errors has no entry in `flows`.
 */
export function readFlowYaml(text: string, registry: FlowStepRegistry, options: FlowYamlReadOptions = {}): { flows: FlowYamlDocument[]; errors: FlowYamlError[] } {
    const reader = new Reader(registry, options);
    const { flows } = reader.read(text);
    return { flows, errors: reader.errors };
}
