import type { FlowJsonSchema } from '@qodalis/cli-server-abstractions';
import { checkTemplate, checkExpression, parseExpression, parseTemplate, type FlowExpressionNode } from '../expression';
import type { FlowIssue } from '../model';

/** A custom action: a stored definition that becomes the step type `custom.<name>` (contract section 7a). */
export const ACTION_NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
export const INPUT_NAME_PATTERN = /^[a-z][a-zA-Z0-9_]{0,39}$/;
export const MAX_ACTION_INPUTS = 30;
export const DEFAULT_ACTION_GROUP = 'Custom';
export const ACTION_PREFIX = 'custom.';
export const INPUT_TYPES = ['string', 'text', 'number', 'boolean', 'select', 'json'] as const;
export const RUN_KINDS = ['command', 'http', 'flow'] as const;
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const MAX_COMMANDS = 50;

export type ActionInputType = (typeof INPUT_TYPES)[number];

export interface ActionInput {
    name: string;
    title?: string;
    description?: string;
    type: ActionInputType;
    required?: boolean;
    default?: unknown;
    /** For `select`. */
    options?: string[];
}

export interface ActionRun {
    type: 'command' | 'http' | 'flow';
    commands?: string[];
    continueOnError?: boolean;
    method?: string;
    url?: string;
    headers?: Record<string, unknown>;
    body?: unknown;
    expectStatus?: Array<string | number>;
    flow?: string;
    input?: Record<string, unknown>;
    wait?: boolean;
}

export interface ActionDefinition {
    name: string;
    title?: string;
    description?: string;
    icon?: string;
    group?: string;
    inputs?: ActionInput[];
    run: ActionRun;
    /** An expression over `{ input, result }`, or an object or list whose texts are templates over the same (the expression language has no object literal). */
    output?: string | Record<string, unknown> | unknown[];
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const issue = (code: string, field: string, message: string): FlowIssue => ({ code, field, message, severity: 'error' });
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

export const typeOfAction = (name: string): string => `${ACTION_PREFIX}${name}`;

/** The canonical form: empty members dropped, `group` and `inputs` left as written (defaults are applied when the type is built). */
export function canonicalizeAction(def: ActionDefinition): ActionDefinition {
    const out: ActionDefinition = { name: def.name } as ActionDefinition;
    for (const key of ['title', 'description', 'icon', 'group'] as const) if (typeof def[key] === 'string' && def[key] !== '') (out as unknown as Record<string, unknown>)[key] = def[key];
    if (Array.isArray(def.inputs) && def.inputs.length) {
        out.inputs = def.inputs.map((i) => {
            const input: ActionInput = { name: i.name, type: i.type };
            if (i.title) input.title = i.title;
            if (i.description) input.description = i.description;
            if (i.required) input.required = true;
            if (i.default !== undefined && i.default !== null) input.default = i.default;
            if (i.type === 'select' && Array.isArray(i.options)) input.options = i.options;
            return input;
        });
    }
    out.run = Object.fromEntries(Object.entries(def.run ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0))) as unknown as ActionRun;
    if ((typeof def.output === 'string' && def.output.trim()) || (def.output && typeof def.output === 'object')) out.output = def.output;
    return out;
}

/** Every root name an expression reads (`input`, `result`, ...). */
function rootsOf(node: FlowExpressionNode, into: Set<string>): void {
    switch (node.k) {
        case 'name':
            into.add(node.name);
            return;
        case 'member':
            rootsOf(node.object, into);
            return;
        case 'index':
            rootsOf(node.object, into);
            rootsOf(node.key, into);
            return;
        case 'call':
            node.args.forEach((a) => rootsOf(a, into));
            return;
        case 'array':
            node.items.forEach((a) => rootsOf(a, into));
            return;
        case 'not':
        case 'neg':
            rootsOf(node.operand, into);
            return;
        case 'or':
        case 'and':
            node.operands.forEach((a) => rootsOf(a, into));
            return;
        case 'chain':
            rootsOf(node.first, into);
            node.rest.forEach((r) => rootsOf(r.node, into));
            return;
        case 'cond':
            rootsOf(node.test, into);
            rootsOf(node.then, into);
            rootsOf(node.else, into);
            return;
        default:
            return;
    }
}

const RUN_ROOTS = ['input', 'secrets', 'run', 'flow'];
const OUTPUT_ROOTS = ['input', 'result'];

/** Checks every template of a value: it parses, and reads only the allowed roots. */
function checkTemplates(value: unknown, field: string, allowed: string[], issues: FlowIssue[]): void {
    if (typeof value === 'string') {
        const error = checkTemplate(value);
        if (error) {
            issues.push(issue('invalid_expression', field, `${field}: ${error.message} (position ${error.position})`));
            return;
        }
        if (!value.includes('{{')) return;
        const roots = new Set<string>();
        for (const part of parseTemplate(value).parts) if ('node' in part) rootsOf(part.node, roots);
        for (const root of roots) if (!allowed.includes(root)) issues.push(issue('invalid_expression', field, `${field}: ${root} is not available here (use ${allowed.join(', ')})`));
    } else if (Array.isArray(value)) value.forEach((item, i) => checkTemplates(item, `${field}.${i}`, allowed, issues));
    else if (isObject(value)) for (const [key, item] of Object.entries(value)) checkTemplates(item, `${field}.${key}`, allowed, issues);
}

function defaultMatches(input: ActionInput): boolean {
    const v = input.default;
    if (v === undefined || v === null) return true;
    switch (input.type) {
        case 'string':
        case 'text':
            return typeof v === 'string';
        case 'number':
            return typeof v === 'number' && Number.isFinite(v);
        case 'boolean':
            return typeof v === 'boolean';
        case 'select':
            return typeof v === 'string' && (input.options ?? []).includes(v);
        case 'json':
            return typeof v === 'object';
    }
}

/** The problems of a definition (empty when it is fine). `field` is a dotted path (`inputs.0.name`, `run.url`). */
export function validateAction(definition: unknown): FlowIssue[] {
    const issues: FlowIssue[] = [];
    if (!isObject(definition)) return [issue('invalid_field', '', 'the definition must be an object')];
    const d = definition;
    if (typeof d.name !== 'string' || !ACTION_NAME_PATTERN.test(d.name)) issues.push(issue('invalid_field', 'name', 'name must match ^[a-z][a-z0-9_]{0,39}$'));
    if (d.title !== undefined && !text(d.title, 200)) issues.push(issue('invalid_field', 'title', 'title must be text of at most 200 characters'));
    if (d.description !== undefined && !text(d.description, 2000)) issues.push(issue('invalid_field', 'description', 'description must be text of at most 2000 characters'));
    if (d.icon !== undefined && !text(d.icon, 16)) issues.push(issue('invalid_field', 'icon', 'icon must be text of at most 16 characters'));
    if (d.group !== undefined && (!text(d.group, 60) || d.group === '' || /^(trigger|control|action)$/i.test(d.group))) issues.push(issue('invalid_field', 'group', 'group must be text of at most 60 characters, not trigger, control or action'));

    if (d.inputs !== undefined) {
        if (!Array.isArray(d.inputs)) issues.push(issue('invalid_field', 'inputs', 'inputs must be a list'));
        else {
            if (d.inputs.length > MAX_ACTION_INPUTS) issues.push(issue('invalid_field', 'inputs', `an action has at most ${MAX_ACTION_INPUTS} inputs`));
            const seen = new Set<string>();
            d.inputs.forEach((raw, i) => {
                const at = (key: string) => `inputs.${i}.${key}`;
                if (!isObject(raw)) return void issues.push(issue('invalid_field', `inputs.${i}`, 'an input must be an object'));
                if (typeof raw.name !== 'string' || !INPUT_NAME_PATTERN.test(raw.name)) issues.push(issue('invalid_field', at('name'), 'name must match ^[a-z][a-zA-Z0-9_]{0,39}$'));
                else if (seen.has(raw.name)) issues.push(issue('invalid_field', at('name'), `the input name ${raw.name} is used twice`));
                else seen.add(raw.name);
                if (raw.title !== undefined && !text(raw.title, 200)) issues.push(issue('invalid_field', at('title'), 'title must be text of at most 200 characters'));
                if (raw.description !== undefined && !text(raw.description, 2000)) issues.push(issue('invalid_field', at('description'), 'description must be text of at most 2000 characters'));
                if (!(INPUT_TYPES as readonly string[]).includes(String(raw.type))) return void issues.push(issue('invalid_field', at('type'), `type must be one of ${INPUT_TYPES.join(', ')}`));
                if (raw.required !== undefined && typeof raw.required !== 'boolean') issues.push(issue('invalid_field', at('required'), 'required must be true or false'));
                if (raw.type === 'select') {
                    if (!Array.isArray(raw.options) || raw.options.length === 0 || raw.options.some((o) => typeof o !== 'string' || o === '') || new Set(raw.options).size !== raw.options.length) {
                        issues.push(issue('missing_field', at('options'), 'a select needs options: a list of distinct, non-empty texts'));
                    }
                } else if (raw.options !== undefined) issues.push(issue('invalid_field', at('options'), 'only a select has options'));
                if (!defaultMatches(raw as unknown as ActionInput)) issues.push(issue('invalid_field', at('default'), `the default does not match the type ${String(raw.type)}`));
                if ((raw.type === 'string' || raw.type === 'text') && typeof raw.default === 'string') checkTemplates(raw.default, at('default'), ['input', 'secrets', 'run', 'flow'], issues);
            });
        }
    }

    const run = d.run;
    if (!isObject(run)) issues.push(issue('missing_field', 'run', 'run is required: what the action does'));
    else {
        const kind = String(run.type);
        if (!(RUN_KINDS as readonly string[]).includes(kind)) issues.push(issue('invalid_field', 'run.type', `run.type must be one of ${RUN_KINDS.join(', ')}`));
        else if (kind === 'command') {
            if (!Array.isArray(run.commands) || run.commands.length === 0 || run.commands.length > MAX_COMMANDS || run.commands.some((c) => typeof c !== 'string' || c.trim() === '')) {
                issues.push(issue('missing_field', 'run.commands', `run.commands must be a list of 1 to ${MAX_COMMANDS} commands`));
            }
            if (run.continueOnError !== undefined && typeof run.continueOnError !== 'boolean') issues.push(issue('invalid_field', 'run.continueOnError', 'continueOnError must be true or false'));
        } else if (kind === 'http') {
            if (typeof run.url !== 'string' || run.url.trim() === '') issues.push(issue('missing_field', 'run.url', 'run.url is required'));
            if (run.method !== undefined && !HTTP_METHODS.includes(String(run.method).toUpperCase())) issues.push(issue('invalid_field', 'run.method', `method must be one of ${HTTP_METHODS.join(', ')}`));
            if (run.headers !== undefined && !isObject(run.headers)) issues.push(issue('invalid_field', 'run.headers', 'headers must be an object'));
            if (run.expectStatus !== undefined && (!Array.isArray(run.expectStatus) || run.expectStatus.some((s) => !(typeof s === 'number' || (typeof s === 'string' && /^([1-5]\d\d|[1-5]xx)$/.test(s)))))) {
                issues.push(issue('invalid_field', 'run.expectStatus', 'expectStatus is a list of codes or classes such as 200 and "2xx"'));
            }
        } else if (kind === 'flow') {
            if (typeof run.flow !== 'string' || run.flow.trim() === '') issues.push(issue('missing_field', 'run.flow', 'run.flow is required: the name of the flow to start'));
            if (run.input !== undefined && !isObject(run.input)) issues.push(issue('invalid_field', 'run.input', 'input must be an object'));
            if (run.wait !== undefined && typeof run.wait !== 'boolean') issues.push(issue('invalid_field', 'run.wait', 'wait must be true or false'));
        }
        checkTemplates(Object.fromEntries(Object.entries(run).filter(([k]) => k !== 'type')), 'run', RUN_ROOTS, issues);
    }
    if (d.output !== undefined && d.output !== null) {
        if (typeof d.output === 'string') {
            if (d.output.length > 2000) issues.push(issue('invalid_field', 'output', 'output must be an expression of at most 2000 characters'));
            else if (d.output.trim()) {
                const error = checkExpression(d.output);
                if (error) issues.push(issue('invalid_expression', 'output', `output: ${error.message} (position ${error.position})`));
                else {
                    const roots = new Set<string>();
                    rootsOf(parseExpression(d.output), roots);
                    for (const root of roots) if (!OUTPUT_ROOTS.includes(root)) issues.push(issue('invalid_expression', 'output', `output: ${root} is not available here (use ${OUTPUT_ROOTS.join(', ')})`));
                }
            }
        } else if (typeof d.output === 'object') checkTemplates(d.output, 'output', OUTPUT_ROOTS, issues);
        else issues.push(issue('invalid_field', 'output', 'output must be an expression, or an object or list of templates'));
    }
    return issues;
}

/** The permissions a flow using the action's step must grant. */
export const requiredPermissionsOf = (def: ActionDefinition): string[] => (def.run.type === 'http' ? ['http:request'] : def.run.type === 'flow' ? ['flows:run'] : []);

/** The settings form of the step: one property per input. */
export function configSchemaOf(def: ActionDefinition): FlowJsonSchema {
    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const input of def.inputs ?? []) {
        const base: Record<string, unknown> = { title: input.title ?? input.name, ...(input.description ? { description: input.description } : {}), ...(input.default !== undefined ? { default: input.default } : {}) };
        switch (input.type) {
            case 'string':
                properties[input.name] = { type: 'string', ...base };
                break;
            case 'text':
                properties[input.name] = { type: 'string', format: 'multiline', ...base };
                break;
            case 'number':
                properties[input.name] = { type: 'number', ...base };
                break;
            case 'boolean':
                properties[input.name] = { type: 'boolean', ...base };
                break;
            case 'select':
                properties[input.name] = { type: 'string', enum: input.options ?? [], ...base };
                break;
            case 'json':
                properties[input.name] = base;
                break;
        }
        if (input.required && input.default === undefined) required.push(input.name);
    }
    return { type: 'object', properties, ...(required.length ? { required } : {}) } as FlowJsonSchema;
}
