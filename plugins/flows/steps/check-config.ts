import type { FlowJsonSchema } from '@qodalis/cli-server-abstractions';
import { checkExpression, checkTemplate, FlowExpressionError } from '../expression';
import { parseDuration, type FlowIssue } from '../model';

// The JSON Schema subset of section 7 (contract), as the validator and the engine check a node's config

type Schema = Record<string, unknown>;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const issue = (code: string, field: string, message: string): FlowIssue => ({ code, field, message, severity: 'error' });
const CRON_FIELD = /^[0-9*/,-]+$/;
const CRON_RANGES: Array<[number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
];

/** The problem of a 5-field cron expression (`*`, lists, ranges, steps; digits only), or undefined. */
export function cronProblem(text: string): string | undefined {
    const fields = text.trim().split(/\s+/);
    if (fields.length !== 5) return 'a cron expression has 5 fields: minute hour day-of-month month day-of-week';
    for (let i = 0; i < 5; i++) {
        const [min, max] = CRON_RANGES[i];
        if (!CRON_FIELD.test(fields[i])) return `field ${i + 1} may only hold digits, *, /, , and -`;
        for (const item of fields[i].split(',')) {
            const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
            if (!m) return `field ${i + 1} has an invalid part "${item}"`;
            const [, base, lo, hi, step] = m;
            if (step !== undefined && Number(step) < 1) return `field ${i + 1} has a step of 0`;
            if (base === '*') continue;
            const a = Number(lo);
            const b = hi === undefined ? a : Number(hi);
            if (a < min || a > max || b < min || b > max) return `field ${i + 1} must be from ${min} to ${max}`;
            if (hi !== undefined && a > b) return `field ${i + 1} has the range ${a}-${b} backwards`;
        }
    }
    return undefined;
}

/** True when `zone` is an IANA time zone this runtime knows. */
export function isTimeZone(zone: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return /^[A-Za-z0-9_+\-/]+$/.test(zone);
    } catch {
        return false;
    }
}

function expressionIssue(path: string, err: FlowExpressionError): FlowIssue {
    return issue('invalid_expression', path, `${path}: ${err.message} (position ${err.position})`);
}

/** Every string below `value` is a template: an unparseable `{{ }}` is `invalid_expression` at its dotted path. */
/** Set while a rendered config is checked (see {@link checkRenderedConfig}): values are data, not templates. */
let RENDERED = false;

function checkTemplates(value: unknown, path: string, out: FlowIssue[]): void {
    if (RENDERED) return;
    if (typeof value === 'string') {
        const err = checkTemplate(value);
        if (err) out.push(expressionIssue(path, err));
    } else if (Array.isArray(value)) value.forEach((item, i) => checkTemplates(item, `${path}.${i}`, out));
    else if (isObject(value)) for (const key of Object.keys(value)) checkTemplates(value[key], `${path}.${key}`, out);
}

function checkValue(schema: Schema, value: unknown, path: string, out: FlowIssue[], inList = false): void {
    const type = schema.type;
    const bad = (what: string): void => {
        out.push(issue('invalid_field', path, `${path} must be ${what}`));
    };
    // An expression field of a rendered config holds the expression's value, of any type
    if (RENDERED && schema.format === 'expression') return;
    if (type === 'string') {
        // In a list of strings a number is accepted and stays as written (contract section 7: `expectStatus: [200]`)
        if (typeof value === 'number' && Number.isFinite(value) && inList) return;
        if (typeof value !== 'string') return bad('a string');
        if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return bad(`one of ${schema.enum.join(', ')}`);
        const format = schema.format;
        // A verbatim field is text, never a template (the step's own rule says what it may hold)
        if (schema.verbatim === true) return;
        if (format === 'expression') {
            const err = checkExpression(value);
            if (err) out.push(expressionIssue(path, err));
            return;
        }
        if (!RENDERED) {
            const templateError = checkTemplate(value);
            if (templateError) return void out.push(expressionIssue(path, templateError));
            if (value.includes('{{')) return; // a placeholder: the rendered value is checked when the step runs
        }
        if (format === 'cron') {
            const problem = cronProblem(value);
            if (problem) bad(`a valid cron expression (${problem})`);
        } else if (format === 'time-zone') {
            if (!isTimeZone(value)) bad('an IANA time zone');
        } else if (format === 'duration') {
            if (parseDuration(value) === undefined) bad('a duration such as 30s, 5m or 1.5h');
        }
        return;
    }
    if (type === 'number' || type === 'integer') {
        if (typeof value !== 'number' || !Number.isFinite(value)) return bad(type === 'integer' ? 'an integer' : 'a number');
        if (type === 'integer' && !Number.isInteger(value)) return bad('an integer');
        if (typeof schema.minimum === 'number' && value < schema.minimum) return bad(`at least ${schema.minimum}`);
        if (typeof schema.maximum === 'number' && value > schema.maximum) return bad(`at most ${schema.maximum}`);
        if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return bad(`one of ${schema.enum.join(', ')}`);
        return;
    }
    if (type === 'boolean') {
        if (typeof value !== 'boolean') bad('true or false');
        return;
    }
    if (type === 'array') {
        if (!Array.isArray(value)) return bad('a list');
        const items = isObject(schema.items) ? schema.items : undefined;
        value.forEach((item, i) => (items ? checkValue(items, item, `${path}.${i}`, out, true) : checkTemplates(item, `${path}.${i}`, out)));
        return;
    }
    if (type === 'object') {
        if (!isObject(value)) return bad('an object');
        if (isObject(schema.properties)) checkObject(schema, value, path, out);
        else checkTemplates(value, path, out);
        return;
    }
    // No type: any JSON value (`action.http` body, `control.end` output)
    if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) return bad(`one of ${schema.enum.join(', ')}`);
    checkTemplates(value, path, out);
}

function checkObject(schema: Schema, config: Record<string, unknown>, prefix: string, out: FlowIssue[]): void {
    const properties = isObject(schema.properties) ? (schema.properties as Record<string, Schema>) : {};
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    const at = (key: string) => (prefix ? `${prefix}.${key}` : key);
    for (const key of required) {
        const value = config[key];
        if (RENDERED && key in config && properties[key]?.format === 'expression') continue;
        if (value === undefined || value === null || value === '') out.push(issue('missing_field', at(key), `${at(key)} is required`));
    }
    for (const key of Object.keys(config)) {
        const value = config[key];
        const property = properties[key];
        if (!property) {
            if (schema.additionalProperties !== true) out.push(issue('invalid_field', at(key), `${at(key)} is not a setting of this step`));
            else checkTemplates(value, at(key), out);
            continue;
        }
        if (value === undefined || value === null || (value === '' && required.includes(key))) continue;
        checkValue(property, value, at(key), out);
    }
}

/**
 * Checks a node's config against its type's schema: `missing_field` (a required field absent, null or empty),
 * `invalid_field` (wrong type, outside an enum or range, a bad duration, cron or time zone, an unknown key unless the
 * schema says `additionalProperties: true`) and `invalid_expression` (a `format: expression` field, or a `{{ }}` in any
 * string, that does not parse). `field` is the dotted path below the top level.
 */
export function checkConfig(schema: FlowJsonSchema, config: Record<string, unknown>): FlowIssue[] {
    const out: FlowIssue[] = [];
    checkObject(schema as Schema, isObject(config) ? config : {}, '', out);
    return out;
}


/**
 * Checks a config after its templates were rendered, with the rules of {@link checkConfig} for values: what a template
 * produced is data (`{{` in it is text), an `expression` field holds any value, and formats (cron, duration, time zone)
 * are checked on the rendered text. A required field that rendered to null or an empty string is `missing_field`.
 */
export function checkRenderedConfig(schema: FlowJsonSchema, config: Record<string, unknown>): FlowIssue[] {
    RENDERED = true;
    try {
        return checkConfig(schema, config);
    } finally {
        RENDERED = false;
    }
}

/**
 * Checks a run's input against a manual trigger's `inputSchema` (the same subset): types, `required`, `enum`, ranges and
 * nested objects and arrays. Unlike a config, an input is data: a `{{` in it is plain text, and keys the schema does not
 * list are allowed unless it says `additionalProperties: false`. The first problem, with its dotted field.
 */
export function checkInput(schema: FlowJsonSchema, input: unknown): { field?: string; message: string } | undefined {
    const problems: Array<{ field?: string; message: string }> = [];
    const visit = (s: Schema, value: unknown, path: string): void => {
        const bad = (what: string): void => void problems.push({ ...(path ? { field: path } : {}), message: `${path || 'the input'} must be ${what}` });
        const type = s.type;
        if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) return bad(`one of ${s.enum.join(', ')}`);
        if (type === 'string' && typeof value !== 'string') return bad('a string');
        if ((type === 'number' || type === 'integer') && (typeof value !== 'number' || !Number.isFinite(value) || (type === 'integer' && !Number.isInteger(value)))) return bad(type === 'integer' ? 'an integer' : 'a number');
        if ((type === 'number' || type === 'integer') && typeof value === 'number') {
            if (typeof s.minimum === 'number' && value < s.minimum) return bad(`at least ${s.minimum}`);
            if (typeof s.maximum === 'number' && value > s.maximum) return bad(`at most ${s.maximum}`);
        }
        if (type === 'boolean' && typeof value !== 'boolean') return bad('true or false');
        if (type === 'array') {
            if (!Array.isArray(value)) return bad('a list');
            if (isObject(s.items)) value.forEach((item, i) => visit(s.items as Schema, item, `${path ? `${path}.` : ''}${i}`));
            return;
        }
        if (type === 'object') {
            if (!isObject(value)) return bad('an object');
            const properties = isObject(s.properties) ? (s.properties as Record<string, Schema>) : {};
            for (const key of Array.isArray(s.required) ? (s.required as string[]) : []) {
                const v = value[key];
                if (v === undefined || v === null || v === '') problems.push({ field: path ? `${path}.${key}` : key, message: `${path ? `${path}.` : ''}${key} is required` });
            }
            for (const key of Object.keys(value)) {
                if (properties[key]) {
                    if (value[key] !== undefined && value[key] !== null) visit(properties[key], value[key], path ? `${path}.${key}` : key);
                } else if (s.additionalProperties === false) problems.push({ field: path ? `${path}.${key}` : key, message: `${path ? `${path}.` : ''}${key} is not an input of this flow` });
            }
        }
    };
    visit(schema as Schema, input, '');
    return problems[0];
}
