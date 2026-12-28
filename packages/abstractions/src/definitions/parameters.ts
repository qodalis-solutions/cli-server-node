/**
 * Parameters: the one model for what a person can fill in to start something (a custom action's inputs, a flow's manual
 * trigger, a runtime job). The list, its validation, the JSON Schema the Console builds its form from, and the check of
 * values against it with defaults applied. Dependency-free.
 */

/** Where a `select` takes its options from instead of a fixed list: a choice provider of the server (`GET /api/v1/qcli/choices/{provider}`). */
export interface ParameterChoices {
    provider: string;
    params?: Record<string, string | number | boolean>;
    paramsFrom?: Record<string, string>;
    allowCustom?: boolean;
}

export const PARAMETER_TYPES = ['string', 'text', 'number', 'boolean', 'select', 'json'] as const;
export type ParameterType = (typeof PARAMETER_TYPES)[number];

export const PARAMETER_NAME_PATTERN = /^[a-z][a-zA-Z0-9_]{0,39}$/;
export const MAX_PARAMETERS = 30;

export interface ParameterDefinition {
    name: string;
    title?: string;
    description?: string;
    type: ParameterType;
    required?: boolean;
    default?: unknown;
    /** For `select`: distinct, non-empty texts. */
    options?: string[];
    /** For `select`, instead of `options`: the options a choice provider offers (any text is accepted as a value). */
    choices?: ParameterChoices;
}

/** A problem of a parameter list, in the shape flows and jobs report issues. */
export interface ParameterIssue {
    code: string;
    field: string;
    message: string;
    severity: 'error';
}

/** Values that do not fit the list: `code` is `invalid_input`, `field` the parameter. */
export class ParameterValuesError extends Error {
    readonly code = 'invalid_input';
    constructor(
        readonly field: string,
        message: string,
    ) {
        super(message);
        this.name = 'ParameterValuesError';
    }
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const issue = (code: string, field: string, message: string): ParameterIssue => ({ code, field, message, severity: 'error' });
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

/** Does `value` fit the type of `parameter`? (`null` and `undefined` always do: that is "no value".) */
function fits(parameter: ParameterDefinition, value: unknown): boolean {
    if (value === undefined || value === null) return true;
    switch (parameter.type) {
        case 'string':
        case 'text':
            return typeof value === 'string';
        case 'number':
            return typeof value === 'number' && Number.isFinite(value);
        case 'boolean':
            return typeof value === 'boolean';
        case 'select':
            return typeof value === 'string' && (parameter.choices ? value !== '' : (parameter.options ?? []).includes(value));
        case 'json':
            return typeof value === 'object';
    }
}

/**
 * The problems of a parameter list (empty when it is fine). `field` is `<field>.<index>.<key>`; `field` itself defaults to `params`
 * (a custom action says `inputs`). `onDefault` lets the caller check more of a text default (a template, for instance).
 */
export function validateParameters(list: unknown, field = 'params', onDefault?: (value: string, at: string) => ParameterIssue[]): ParameterIssue[] {
    const issues: ParameterIssue[] = [];
    if (list === undefined) return issues;
    if (!Array.isArray(list)) return [issue('invalid_field', field, `${field} must be a list`)];
    if (list.length > MAX_PARAMETERS) issues.push(issue('invalid_field', field, `at most ${MAX_PARAMETERS} parameters`));
    const seen = new Set<string>();
    list.forEach((raw, i) => {
        const at = (key: string) => `${field}.${i}.${key}`;
        if (!isObject(raw)) return void issues.push(issue('invalid_field', `${field}.${i}`, 'a parameter must be an object'));
        if (typeof raw.name !== 'string' || !PARAMETER_NAME_PATTERN.test(raw.name)) issues.push(issue('invalid_field', at('name'), 'name must match ^[a-z][a-zA-Z0-9_]{0,39}$'));
        else if (seen.has(raw.name)) issues.push(issue('invalid_field', at('name'), `the name ${raw.name} is used twice`));
        else seen.add(raw.name);
        if (raw.title !== undefined && !text(raw.title, 200)) issues.push(issue('invalid_field', at('title'), 'title must be text of at most 200 characters'));
        if (raw.description !== undefined && !text(raw.description, 2000)) issues.push(issue('invalid_field', at('description'), 'description must be text of at most 2000 characters'));
        if (!(PARAMETER_TYPES as readonly string[]).includes(String(raw.type))) return void issues.push(issue('invalid_field', at('type'), `type must be one of ${PARAMETER_TYPES.join(', ')}`));
        if (raw.required !== undefined && typeof raw.required !== 'boolean') issues.push(issue('invalid_field', at('required'), 'required must be true or false'));
        if (raw.type === 'select' && raw.choices !== undefined) {
            const c = raw.choices;
            if (!isObject(c) || typeof c.provider !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(c.provider)) issues.push(issue('invalid_field', at('choices'), 'choices needs a provider id'));
            else if (raw.options !== undefined) issues.push(issue('invalid_field', at('options'), 'a select has options or choices, not both'));
        } else if (raw.type === 'select') {
            if (!Array.isArray(raw.options) || raw.options.length === 0 || raw.options.some((o) => typeof o !== 'string' || o === '') || new Set(raw.options).size !== raw.options.length) {
                issues.push(issue('missing_field', at('options'), 'a select needs options: a list of distinct, non-empty texts'));
            }
        } else if (raw.options !== undefined) issues.push(issue('invalid_field', at('options'), 'only a select has options'));
        if (raw.type !== 'select' && raw.choices !== undefined) issues.push(issue('invalid_field', at('choices'), 'only a select has choices'));
        if (!fits(raw as unknown as ParameterDefinition, raw.default)) issues.push(issue('invalid_field', at('default'), `the default does not match the type ${String(raw.type)}`));
        else if ((raw.type === 'string' || raw.type === 'text') && typeof raw.default === 'string' && onDefault) issues.push(...onDefault(raw.default, at('default')));
    });
    return issues;
}

/** A parameter list in the canonical form: empty members dropped, `required` only when true. */
export function canonicalizeParameters(list: ParameterDefinition[]): ParameterDefinition[] {
    return list.map((p) => {
        const out: ParameterDefinition = { name: p.name } as ParameterDefinition;
        if (p.title) out.title = p.title;
        if (p.description) out.description = p.description;
        out.type = p.type;
        if (p.required) out.required = true;
        if (p.default !== undefined && p.default !== null) out.default = p.default;
        if (p.type === 'select' && Array.isArray(p.options)) out.options = p.options;
        if (p.type === 'select' && p.choices) out.choices = p.choices;
        return out;
    });
}

/** The JSON Schema of a list: titles, descriptions, defaults, `enum` for a select, `format: multiline` for text, `required` for what has no default. */
export function parametersToSchema(list: ParameterDefinition[] | undefined): { type: 'object'; properties: Record<string, Record<string, unknown>>; required?: string[] } {
    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const p of list ?? []) {
        const base: Record<string, unknown> = { title: p.title ?? p.name, ...(p.description ? { description: p.description } : {}), ...(p.default !== undefined && p.default !== null ? { default: p.default } : {}) };
        switch (p.type) {
            case 'string':
                properties[p.name] = { type: 'string', ...base };
                break;
            case 'text':
                properties[p.name] = { type: 'string', format: 'multiline', ...base };
                break;
            case 'number':
                properties[p.name] = { type: 'number', ...base };
                break;
            case 'boolean':
                properties[p.name] = { type: 'boolean', ...base };
                break;
            case 'select':
                properties[p.name] = p.choices ? { type: 'string', choices: p.choices, ...base } : { type: 'string', enum: p.options ?? [], ...base };
                break;
            case 'json':
                properties[p.name] = base;
                break;
        }
        if (p.required && (p.default === undefined || p.default === null)) required.push(p.name);
    }
    return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

/**
 * Checks `values` against the list and returns them with the defaults applied (parameters without a value or default stay
 * absent). Throws {@link ParameterValuesError} (`invalid_input`, `field`) for an unknown name, a wrong type, a select outside its
 * options, or a required parameter without a value.
 */
export function checkParameterValues(list: ParameterDefinition[] | undefined, values: unknown): Record<string, unknown> {
    if (values !== undefined && values !== null && !isObject(values)) throw new ParameterValuesError('', 'the values must be an object');
    const given = (values ?? {}) as Record<string, unknown>;
    const params = list ?? [];
    const known = new Set(params.map((p) => p.name));
    for (const key of Object.keys(given)) if (!known.has(key)) throw new ParameterValuesError(key, `${key} is not a parameter`);
    const out: Record<string, unknown> = {};
    for (const p of params) {
        let value = given[p.name];
        if (value === undefined || value === null || value === '') value = p.default ?? undefined;
        if (value === undefined || value === null) {
            if (p.required) throw new ParameterValuesError(p.name, `${p.name} is required`);
            continue;
        }
        if (!fits(p, value)) throw new ParameterValuesError(p.name, p.type === 'select' && !p.choices ? `${p.name} must be one of ${(p.options ?? []).join(', ')}` : `${p.name} must be of type ${p.type}`);
        out[p.name] = value;
    }
    return out;
}
