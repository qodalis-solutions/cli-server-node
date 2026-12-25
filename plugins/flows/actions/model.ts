import { validateRunKind, expressionRoots, isBareSecretReference, readsSecrets, SECRET_EXPRESSION_MESSAGE, canonicalizeParameters, parametersToSchema, validateParameters, type FlowJsonSchema, type ParameterDefinition } from '@qodalis/cli-server-abstractions';
import { checkTemplate, checkExpression, parseExpression, parseTemplate, type FlowExpressionNode } from '../expression';
import type { FlowIssue } from '../model';

/** A custom action: a stored definition that becomes the step type `custom.<name>` (contract section 7a). */
export const ACTION_NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
export { PARAMETER_NAME_PATTERN as INPUT_NAME_PATTERN, MAX_PARAMETERS as MAX_ACTION_INPUTS } from '@qodalis/cli-server-abstractions';
export const DEFAULT_ACTION_GROUP = 'Custom';
export const ACTION_PREFIX = 'custom.';
const MAX_ACTION_PERMISSIONS = 50;
const PERMISSION_PATTERN = /^(\*|[a-z][a-z0-9_.-]*(:([a-z0-9_.-]+|\*))*)$/i;
export const RUN_KINDS = ['command', 'http', 'flow'] as const;

/** The inputs of an action are the shared parameter list (contract section 7b). */
export type ActionInput = ParameterDefinition;
export type ActionInputType = ParameterDefinition['type'];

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
    /**
     * What the action may do (default none): inside it a permission is held only when the flow or job that uses it and this
     * list both hold it. Whoever saves the action must hold every one of them.
     */
    permissions?: string[];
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
    if (Array.isArray(def.inputs) && def.inputs.length) out.inputs = canonicalizeParameters(def.inputs);
    if (Array.isArray(def.permissions) && def.permissions.length) out.permissions = [...def.permissions];
    out.run = Object.fromEntries(Object.entries(def.run ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0))) as unknown as ActionRun;
    if ((typeof def.output === 'string' && def.output.trim()) || (def.output && typeof def.output === 'object')) out.output = def.output;
    return out;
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
        for (const part of parseTemplate(value).parts) {
            if (!('node' in part)) continue;
            expressionRoots(part.node, roots);
            if (readsSecrets(part.node) && !isBareSecretReference(part.node)) issues.push(issue('secret_expression', field, `${field}: ${SECRET_EXPRESSION_MESSAGE}`));
        }
        for (const root of roots) if (!allowed.includes(root)) issues.push(issue('invalid_expression', field, `${field}: ${root} is not available here (use ${allowed.join(', ')})`));
    } else if (Array.isArray(value)) value.forEach((item, i) => checkTemplates(item, `${field}.${i}`, allowed, issues));
    else if (isObject(value)) for (const [key, item] of Object.entries(value)) checkTemplates(item, `${field}.${key}`, allowed, issues);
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

    if (d.permissions !== undefined && d.permissions !== null) {
        if (!Array.isArray(d.permissions) || d.permissions.length > MAX_ACTION_PERMISSIONS || d.permissions.some((p) => typeof p !== 'string' || !PERMISSION_PATTERN.test(p))) {
            issues.push(issue('invalid_field', 'permissions', `permissions must be a list of at most ${MAX_ACTION_PERMISSIONS} permission names such as http:request or users:*`));
        }
    }

    issues.push(...(validateParameters(d.inputs, 'inputs', (value, at) => {
        const found: FlowIssue[] = [];
        checkTemplates(value, at, RUN_ROOTS, found);
        return found as never;
    }) as FlowIssue[]));

    const run = d.run;
    if (!isObject(run)) issues.push(issue('missing_field', 'run', 'run is required: what the action does'));
    else {
        const kind = String(run.type);
        if (!(RUN_KINDS as readonly string[]).includes(kind)) issues.push(issue('invalid_field', 'run.type', `run.type must be one of ${RUN_KINDS.join(', ')}`));
        else issues.push(...(validateRunKind(run, 'run') as FlowIssue[]));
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
                    expressionRoots(parseExpression(d.output), roots);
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
    return parametersToSchema(def.inputs) as FlowJsonSchema;
}
