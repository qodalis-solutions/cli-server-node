import { missingPermissions, validateActors, validateParameters } from '@qodalis/server-abstractions';
import {
    MAX_DEFINITION_BYTES,
    MAX_EDGES,
    MAX_NODES,
    MAX_NODE_NAME_LENGTH,
    NODE_ID_PATTERN,
    ON_ERROR_MODES,
    OVERLAPS,
    RETRY_STRATEGIES,
    TRIGGER_NODE_ID,
    parseDuration,
    scopeProblem,
    type FlowDefinition,
    type FlowEdge,
    type FlowIssue,
    type FlowNode,
} from './model';
import { checkExpression } from './expression';
import { checkConfig } from './steps/check-config';
import { STEP_CACHE_NAMESPACE } from './steps/step-cache';
import { secretIssues, webhookSecretIssue } from './secret-rules';
import { validateTaskConfig } from './tasks/model';
import type { FlowStepRegistry } from './steps/registry';

export interface FlowValidationContext {
    /** True when the permission catalog has the permission. */
    hasPermission(name: string): boolean;
    /** What `commands.executor.requiredPermissions(command)` answers for a literal command line (`commands:execute` is a step permission anyway). */
    commandPermissions?(command: string): string[];
    /** True for an event type the catalog declares without `publishable`: a flow cannot publish it. */
    reservedEventType?(type: string): boolean;
    /** Why a literal event type may not start or resume a flow that holds these permissions (`event_not_triggerable`, `event_permission`), or undefined. */
    eventTrigger?(type: string, permissions: string[]): { code: string; message: string } | undefined;
    /** The setting `maxRunDays`: a task's due time, a wait or an event wait longer than this can never finish inside the run's life. */
    maxRunDays?: number;
    /** The plugin option `cacheNamespaces`: namespaces besides `flows.steps` a `cache.invalidate` step may name (default none). */
    cacheNamespaces?: string[];
}

const MAX_WAIT_MS = 30 * 86_400_000;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown) => value !== undefined && value !== null && value !== '';

function problem(code: string, message: string, where: { nodeId?: string; edgeId?: string; field?: string } = {}, severity: 'error' | 'warning' = 'error'): FlowIssue {
    return { ...where, code, message, severity };
}

/** The `cache` option of `action.http` (GET only) and `action.command` (contract 35.6): `{ key, ttlSeconds }`, nothing else. The generic check says missing members and wrong types; this adds the rules of the contract. */
function checkStepCache(node: FlowNode, config: Record<string, unknown>, out: FlowIssue[]): void {
    if (config.cache === undefined || config.cache === null) return;
    if (node.type === 'action.http') {
        const method = config.method;
        if (method !== undefined && method !== null && method !== '' && !(typeof method === 'string' && method === 'GET')) {
            out.push(problem('invalid_field', 'a step can cache its result only for method GET (written as GET, not a template)', { nodeId: node.id, field: 'cache' }));
        }
    }
}

const MAX_INVALIDATE_ITEMS = 50;

/** The `cache.invalidate` step: a namespace the plugin allows, tags and/or keys, at most 50 of each (contract 35.6). */
function checkCacheInvalidate(node: FlowNode, config: Record<string, unknown>, options: string[], out: FlowIssue[]): void {
    const where = (field: string) => ({ nodeId: node.id, field });
    const namespace = config.namespace;
    if (typeof namespace === 'string' && namespace !== '' && ![STEP_CACHE_NAMESPACE, ...options].includes(namespace)) {
        out.push(problem('invalid_field', `a flow may invalidate only ${[STEP_CACHE_NAMESPACE, ...options].join(', ')} (the plugin option cacheNamespaces adds more), not ${namespace}`, where('namespace')));
    }
    let given = 0;
    for (const field of ['tags', 'keys'] as const) {
        const value = config[field];
        if (value === undefined || value === null) continue;
        if (!Array.isArray(value)) continue; // the generic check says it must be a list
        if (value.length > MAX_INVALIDATE_ITEMS) out.push(problem('invalid_field', `${field} has at most ${MAX_INVALIDATE_ITEMS} entries`, where(field)));
        else given += value.length;
        value.forEach((item, i) => {
            if (typeof item !== 'string' || item === '') out.push(problem('invalid_field', `${field}.${i} must be text that is not empty`, where(`${field}.${i}`)));
        });
    }
    // Nothing to delete (and no other problem with the lists to report instead)
    if (given === 0 && !out.some((i) => i.nodeId === node.id && (i.field === 'tags' || i.field === 'keys' || i.field?.startsWith('tags.') || i.field?.startsWith('keys.')))) {
        out.push(problem('missing_field', 'give tags or keys to delete', where('tags')));
    }
}

function checkDuration(value: unknown, field: string, nodeId: string, min: number, max: number, out: FlowIssue[]): void {
    const ms = parseDuration(value);
    if (ms === undefined) out.push(problem('invalid_field', `${field} must be a duration such as 30s, 5m or 1.5h`, { nodeId, field }));
    else if (ms < min || ms > max) out.push(problem('invalid_field', `${field} must be from 1s to 1h`, { nodeId, field }));
}

function checkPolicy(node: FlowNode, hasErrorEdge: boolean, out: FlowIssue[]): void {
    const policy = node.policy as unknown;
    if (policy === undefined || policy === null) return;
    const at = (field: string) => ({ nodeId: node.id, field });
    if (!isObject(policy)) return void out.push(problem('invalid_field', 'policy must be an object', at('policy')));
    if (policy.retries !== undefined && (typeof policy.retries !== 'number' || !Number.isInteger(policy.retries) || policy.retries < 0 || policy.retries > 10)) {
        out.push(problem('invalid_field', 'policy.retries must be a whole number from 0 to 10', at('policy.retries')));
    }
    if (policy.retryDelay !== undefined) checkDuration(policy.retryDelay, 'policy.retryDelay', node.id, 1000, 3_600_000, out);
    if (policy.timeout !== undefined) checkDuration(policy.timeout, 'policy.timeout', node.id, 1000, 3_600_000, out);
    if (policy.retryStrategy !== undefined && !RETRY_STRATEGIES.includes(policy.retryStrategy as string)) {
        out.push(problem('invalid_field', 'policy.retryStrategy must be fixed, linear or exponential', at('policy.retryStrategy')));
    }
    if (policy.onError !== undefined && !ON_ERROR_MODES.includes(policy.onError as string)) {
        out.push(problem('invalid_field', 'policy.onError must be fail, continue or branch', at('policy.onError')));
    } else if (policy.onError === 'branch' && !hasErrorEdge) {
        out.push(problem('no_error_branch', 'onError is branch but no edge leaves the error port', { nodeId: node.id }));
    }
}

function checkLimits(definition: FlowDefinition, out: FlowIssue[]): void {
    const limits = definition.limits as unknown;
    if (limits === undefined || limits === null) return;
    if (!isObject(limits)) return void out.push(problem('invalid_field', 'limits must be an object', { field: 'limits' }));
    const whole = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
    if (limits.maxConcurrentRuns !== undefined && !whole(limits.maxConcurrentRuns, 1, 100)) {
        out.push(problem('invalid_field', 'limits.maxConcurrentRuns must be a whole number from 1 to 100', { field: 'limits.maxConcurrentRuns' }));
    }
    if (limits.overlap !== undefined && !OVERLAPS.includes(limits.overlap as string)) {
        out.push(problem('invalid_field', 'limits.overlap must be queue or skip', { field: 'limits.overlap' }));
    }
    if (limits.maxQueued !== undefined && !whole(limits.maxQueued, 1, 100_000)) {
        out.push(problem('invalid_field', 'limits.maxQueued must be a whole number from 1 to 100000', { field: 'limits.maxQueued' }));
    }
}

/** First node of each group of nodes that can reach itself without passing a wait, in node order. */
function cyclesWithoutWait(order: string[], waits: Set<string>, edges: Array<[string, string]>): string[] {
    const index = new Map(order.map((id, i) => [id, i]));
    const next = new Map<string, string[]>();
    const selfLoop = new Set<string>();
    for (const [from, to] of edges) {
        if (waits.has(from) || waits.has(to)) continue;
        if (from === to) selfLoop.add(from);
        if (!next.has(from)) next.set(from, []);
        next.get(from)!.push(to);
    }
    // Tarjan, iterative
    const low = new Map<string, number>();
    const num = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const found: string[] = [];
    let counter = 0;
    for (const root of order) {
        if (num.has(root) || waits.has(root)) continue;
        const work: Array<{ id: string; i: number }> = [{ id: root, i: 0 }];
        num.set(root, counter);
        low.set(root, counter++);
        stack.push(root);
        onStack.add(root);
        while (work.length) {
            const frame = work[work.length - 1];
            const targets = next.get(frame.id) ?? [];
            if (frame.i < targets.length) {
                const to = targets[frame.i++];
                if (!num.has(to)) {
                    num.set(to, counter);
                    low.set(to, counter++);
                    stack.push(to);
                    onStack.add(to);
                    work.push({ id: to, i: 0 });
                } else if (onStack.has(to)) low.set(frame.id, Math.min(low.get(frame.id)!, num.get(to)!));
                continue;
            }
            work.pop();
            if (work.length) {
                const parent = work[work.length - 1].id;
                low.set(parent, Math.min(low.get(parent)!, low.get(frame.id)!));
            }
            if (low.get(frame.id) === num.get(frame.id)) {
                const component: string[] = [];
                let member: string;
                do {
                    member = stack.pop()!;
                    onStack.delete(member);
                    component.push(member);
                } while (member !== frame.id);
                if (component.length > 1 || selfLoop.has(component[0])) found.push(component.sort((a, b) => index.get(a)! - index.get(b)!)[0]);
            }
        }
    }
    return found;
}

/**
 * Validates a definition (contract section 4): every code of the table, with the `field`, `nodeId` and `edgeId` the
 * contract names. A definition is valid when none of the issues has the severity `error`.
 */
export function validateDefinition(definition: FlowDefinition, registry: FlowStepRegistry, context: FlowValidationContext): FlowIssue[] {
    const nodes = Array.isArray(definition?.nodes) ? definition.nodes : [];
    const edges = Array.isArray(definition?.edges) ? definition.edges : [];
    if (nodes.length > MAX_NODES || edges.length > MAX_EDGES || Buffer.byteLength(JSON.stringify(definition ?? {})) > MAX_DEFINITION_BYTES) {
        return [problem('too_large', `a flow has at most ${MAX_NODES} nodes, ${MAX_EDGES} edges and ${MAX_DEFINITION_BYTES / 1024} KB`)];
    }
    const out: FlowIssue[] = [];

    // Nodes: the first of a shared id is the node, the second is only reported
    const byId = new Map<string, FlowNode>();
    const unique: FlowNode[] = [];
    for (const node of nodes) {
        if (byId.has(node?.id)) {
            out.push(problem('duplicate_id', `the node id ${node.id} is used twice`, { nodeId: node.id }));
            continue;
        }
        byId.set(node?.id, node);
        unique.push(node);
    }
    const isTrigger = (node: FlowNode) => registry.get(node.type)?.group === 'trigger';
    const triggers = unique.filter(isTrigger);
    const edgeIds = new Set<string>();
    const usedPorts = new Set<string>();
    const validEdges: FlowEdge[] = [];
    const errorFrom = new Set(edges.filter((e) => e?.port === 'error').map((e) => e.from));

    // Flow-level fields
    if (definition.variables !== undefined && definition.variables !== null && !isObject(definition.variables)) {
        out.push(problem('invalid_field', 'variables must be an object', { field: 'variables' }));
    }
    if (definition.scope !== undefined && definition.scope !== null) {
        const message = scopeProblem(definition.scope);
        if (message) out.push(problem('invalid_field', message, { field: 'scope' }));
    }
    if (definition.runners !== undefined && definition.runners !== null) {
        for (const i of validateActors(definition.runners, 'runners')) out.push(problem('invalid_field', i.message, { field: i.field }));
    }
    for (const node of nodes) {
        const lane = (node as { lane?: unknown }).lane;
        if (lane !== undefined && lane !== null && (typeof lane !== 'string' || lane.trim() === '' || lane.length > 40)) out.push(problem('invalid_field', 'lane must be text of 1 to 40 characters', { nodeId: node.id, field: 'lane' }));
    }
    const granted: string[] = [];
    if (definition.permissions !== undefined && definition.permissions !== null) {
        if (!Array.isArray(definition.permissions) || definition.permissions.some((p) => typeof p !== 'string')) {
            out.push(problem('invalid_field', 'permissions must be a list of permission names', { field: 'permissions' }));
        } else {
            for (const name of definition.permissions) {
                granted.push(name);
                if (!context.hasPermission(name)) out.push(problem('unknown_permission', `the permission ${name} is not in the catalog`, { field: 'permissions' }));
            }
        }
    }
    checkLimits(definition, out);

    if (triggers.length === 0) out.push(problem('no_trigger', 'a flow needs a trigger'));
    triggers.slice(1).forEach((t) => out.push(problem('many_triggers', 'a flow has one trigger', { nodeId: t.id })));

    for (const node of unique) {
        const where = { nodeId: node.id };
        const trigger = isTrigger(node);
        if (typeof node.id !== 'string' || !NODE_ID_PATTERN.test(node.id)) out.push(problem('invalid_id', `the node id ${node.id} must match ${NODE_ID_PATTERN.source}`, where));
        else if (trigger && node.id !== TRIGGER_NODE_ID) out.push(problem('invalid_id', 'the id of a trigger is "trigger"', where));
        else if (!trigger && node.id === TRIGGER_NODE_ID) out.push(problem('invalid_id', 'only a trigger is named "trigger"', where));
        if (node.name !== undefined && node.name !== null && (typeof node.name !== 'string' || node.name.length > MAX_NODE_NAME_LENGTH)) {
            out.push(problem('invalid_field', `name must be text of at most ${MAX_NODE_NAME_LENGTH} characters`, { nodeId: node.id, field: 'name' }));
        }
        if (!registry.isAvailable(node.type)) {
            out.push(problem('unknown_type', `the step type ${node.type} is not available`, where));
            continue;
        }
        const step = registry.get(node.type)!;
        const config = isObject(node.config) ? node.config : {};
        for (const found of checkConfig(step.configSchema, config)) out.push({ ...found, nodeId: node.id });
        for (const found of step.checkConfig?.(config) ?? []) out.push(problem('invalid_field', found.message, { nodeId: node.id, field: found.field }));
        for (const found of secretIssues(step.configSchema, config, step.secrets === true, node.type === 'trigger.webhook' ? 'secret' : undefined)) out.push({ ...found, nodeId: node.id });
        if (node.type === 'action.publishEvent' && typeof config.event === 'string' && !config.event.includes('{{') && context.reservedEventType?.(config.event)) {
            out.push(problem('reserved_event_type', `${config.event} is an event of another plugin: a flow cannot publish it`, { nodeId: node.id, field: 'event' }));
        }
        if (node.type === 'control.waitForEvent' && typeof config.event === 'string' && config.event.includes('*')) {
            out.push(problem('invalid_field', 'event is one event type, not a pattern', { nodeId: node.id, field: 'event' }));
        }
        if ((node.type === 'trigger.event' || node.type === 'control.waitForEvent') && typeof config.event === 'string' && !config.event.includes('{{') && !config.event.includes('*')) {
            const refused = context.eventTrigger?.(config.event, definition.permissions ?? []);
            if (refused) out.push(problem(refused.code, refused.message, { nodeId: node.id, field: 'event' }));
        }
        if (node.type === 'databases.query' && typeof config.sql === 'string' && config.sql.includes('{{')) {
            out.push(problem('sql_template', 'sql is not a template: write @name in the statement and give the value in parameters', { nodeId: node.id, field: 'sql' }));
        }
        if (node.type === 'trigger.webhook') {
            const literal = webhookSecretIssue(config.secret);
            if (literal) out.push({ ...literal, nodeId: node.id });
        }

        if (node.type === 'control.waitForEvent' && typeof config.filter === 'string' && config.filter.trim() && !config.filter.includes('{{')) {
            const error = checkExpression(config.filter);
            if (error) out.push(problem('invalid_expression', `filter: ${error.message} (position ${error.position})`, { nodeId: node.id, field: 'filter' }));
        }
        if (node.type === 'control.loop' && typeof config.as === 'string' && config.as && !/^[a-z][a-zA-Z0-9_]{0,39}$/.test(config.as)) {
            out.push(problem('invalid_field', 'as must be a variable name: a letter, then letters, digits and _', { nodeId: node.id, field: 'as' }));
        }
        if (node.type === 'human.task') for (const p of validateTaskConfig(config)) out.push(problem(p.code, p.message, { nodeId: node.id, field: p.field }));
        if (context.maxRunDays !== undefined) {
            const limit = context.maxRunDays * 86_400_000;
            for (const field of node.type === 'human.task' ? ['due'] : node.type === 'control.wait' ? ['duration'] : node.type === 'control.waitForEvent' ? ['timeout'] : []) {
                const v = config[field];
                if (typeof v === 'string' && !v.includes('{{') && (parseDuration(v) ?? 0) > limit && (parseDuration(v) ?? 0) <= MAX_WAIT_MS) out.push(problem('invalid_field', `${field} is longer than ${context.maxRunDays} days, the longest a run may live (setting maxRunDays)`, { nodeId: node.id, field }));
            }
        }

        if (node.type === 'control.wait') {
            const duration = nonEmpty(config.duration);
            const until = nonEmpty(config.until);
            if (!duration && !until) out.push(problem('missing_field', 'a wait needs a duration or an until', { nodeId: node.id, field: 'duration' }));
            else if (duration && until) out.push(problem('invalid_field', 'a wait takes a duration or an until, not both', { nodeId: node.id, field: 'until' }));
            else if (duration) {
                const ms = parseDuration(config.duration);
                if (ms !== undefined && ms > MAX_WAIT_MS) out.push(problem('invalid_field', 'a wait is at most 30 days', { nodeId: node.id, field: 'duration' }));
            }
        }
        if (trigger) {
            if (node.policy !== undefined && node.policy !== null) out.push(problem('invalid_field', 'a trigger has no policy', { nodeId: node.id, field: 'policy' }));
            if (node.type === 'trigger.manual' && config.params !== undefined) {
                if (config.inputSchema !== undefined) out.push(problem('invalid_field', 'a manual trigger takes params or an input schema, not both', { nodeId: node.id, field: 'inputSchema' }));
                for (const p of validateParameters(config.params, 'params')) out.push(problem(p.code, p.message, { nodeId: node.id, field: p.field }));
            }
        } else checkPolicy(node, errorFrom.has(node.id), out);

        if (node.type === 'action.http' || node.type === 'action.command') checkStepCache(node, config, out);
        if (node.type === 'cache.invalidate') checkCacheInvalidate(node, config, context.cacheNamespaces ?? [], out);

        const required = [...(step.requiredPermissions ?? [])];
        if (node.type === 'action.command' && typeof config.command === 'string' && config.command.trim() && !config.command.includes('{{')) {
            required.push(...(context.commandPermissions?.(config.command) ?? []));
        }
        const missing = missingPermissions([...new Set(required)], granted);
        if (missing.length) out.push(problem('missing_permission', `the flow must grant ${missing.join(', ')} for ${node.id}`, { nodeId: node.id, field: 'permissions' }));
    }

    // Edges
    for (const edge of edges) {
        const where = { edgeId: edge?.id };
        if (edgeIds.has(edge?.id)) out.push(problem('duplicate_id', `the edge id ${edge.id} is used twice`, where));
        edgeIds.add(edge?.id);
        const from = byId.get(edge?.from);
        const to = byId.get(edge?.to);
        if (!from || !to) {
            out.push(problem('unknown_node', `the edge ${edge?.id} leaves or enters a node that does not exist`, where));
            continue;
        }
        validEdges.push(edge);
        if (isTrigger(to)) {
            out.push(problem('unknown_port', 'no edge enters a trigger', where));
            continue;
        }
        if (registry.isAvailable(from.type)) {
            const ports = registry.nodePorts(from.type, isObject(from.config) ? from.config : {});
            if (!ports.includes(edge.port)) {
                out.push(problem('unknown_port', `${from.id} has no port ${edge.port}`, where));
                continue;
            }
        }
        const key = `${from.id}\u0000${edge.port}`;
        if (usedPorts.has(key)) out.push(problem('unknown_port', `the port ${edge.port} of ${from.id} already has an edge`, where));
        usedPorts.add(key);
    }

    // Reachability from the first trigger
    if (triggers.length > 0) {
        const next = new Map<string, string[]>();
        for (const e of validEdges) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
        const seen = new Set<string>([triggers[0].id]);
        const queue = [triggers[0].id];
        while (queue.length) for (const to of next.get(queue.shift()!) ?? []) if (!seen.has(to)) (seen.add(to), queue.push(to));
        for (const node of unique) {
            if (!seen.has(node.id) && !(isTrigger(node) && node !== triggers[0])) out.push(problem('unreachable', `no path from the trigger reaches ${node.id}`, { nodeId: node.id }, 'warning'));
        }
    }

    // Cycles that pass through no wait
    // A wait (also a task or an event wait), or a loop, makes a cycle harmless: a loop is the one cycle allowed without a wait
    const waits = new Set(unique.filter((n) => ['control.wait', 'control.waitForEvent', 'human.task', 'control.loop'].includes(n.type) || registry.get(n.type)?.parksOnEvents === true).map((n) => n.id));
    for (const id of cyclesWithoutWait(
        unique.map((n) => n.id),
        waits,
        validEdges.map((e) => [e.from, e.to]),
    )) {
        out.push(problem('cycle_without_wait', `${id} is part of a cycle with no wait`, { nodeId: id }));
    }
    // Two checks can find the same problem (the settings schema and a step's own rule): it is reported once
    const seen = new Set<string>();
    return out.filter((issue) => {
        const key = [issue.code, issue.nodeId ?? '', issue.edgeId ?? '', issue.field ?? '', issue.severity].join('\u0000');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** True when the issues hold no error. */
export function isValid(issues: readonly FlowIssue[]): boolean {
    return !issues.some((i) => i.severity === 'error');
}
