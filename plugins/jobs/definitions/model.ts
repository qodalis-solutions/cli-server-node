/**
 * The definition of a job defined at runtime (contract 2026-12-24-flows-and-events-design.md section 17): the shape,
 * the canonical form and the validation. JSON is camelCase; YAML writes the same keys in snake_case (yaml.ts).
 */
import { CronExpressionParser } from 'cron-parser';
import { canonicalizeParameters, checkTemplate, expressionRoots, parseTemplate, validateParameters, type ParameterDefinition } from '@qodalis/cli-server-abstractions';
import { normalizeJobTags, isValidTimeZone } from '../cli-job-scheduler';
import { parseInterval } from '../interval-parser';

export type JobOrigin = 'ui' | 'file' | 'code';
export type JobOverlap = 'skip' | 'queue' | 'cancel';
export type JobRetryStrategy = 'fixed' | 'linear' | 'exponential';

export interface JobRunDefinition {
    /** `command`, `http`, `flow`, or a step type of the flows plugin (`messaging.send`). */
    type: string;
    commands?: string[];
    continueOnError?: boolean;
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    body?: unknown;
    expectStatus?: Array<string | number>;
    flow?: string;
    input?: unknown;
    wait?: boolean;
    /** The settings of a flows step type. */
    with?: Record<string, unknown>;
}

export interface JobDefinition {
    name: string;
    title?: string;
    description?: string;
    enabled?: boolean;
    schedule?: string;
    timeZone?: string;
    interval?: string;
    onEvent?: string;
    filter?: string;
    permissions?: string[];
    /** What a run may be given (contract section 7b); the texts of `run` are templates over `{ params, job, run, event?, secrets? }`. */
    params?: ParameterDefinition[];
    run: JobRunDefinition;
    retry?: { times?: number; delay?: string; strategy?: JobRetryStrategy };
    timeout?: string;
    overlap?: JobOverlap;
    notifyOnFailure?: boolean;
    group?: string;
    tags?: string[];
}

export interface JobIssue {
    code: string;
    field: string;
    message: string;
    severity: 'error' | 'warning';
}

/** What validation asks of the flows plugin (absent without it). */
export interface JobFlowsPort {
    /** The problem of an expression, or undefined. */
    checkExpression(expression: string): string | undefined;
    /** A step type of the registry: its availability, ports and permissions; undefined for an unknown type. */
    stepKind(type: string): { title: string; available: boolean; ports: string[]; requiredPermissions: string[]; configSchema: Record<string, unknown> } | undefined;
    /** The problems of a step type's settings (`{ field, message }`). */
    checkStepConfig(type: string, config: Record<string, unknown>): Array<{ field: string; message: string }>;
}

export interface JobValidationContext {
    /** Undefined when the flows plugin is not installed. */
    flows?: JobFlowsPort;
    /** Without `flows`, do not report what needs it (a file read at startup, before the flows plugin has mounted). */
    deferFlows?: boolean;
}

export const JOB_NAME_PATTERN = /^[a-z][a-z0-9-]{0,59}$/;
/** Names the API's routes take. */
export const RESERVED_JOB_NAMES = new Set(['schema', 'yaml', 'import']);
export const MIN_INTERVAL_MS = 10_000;
export const DEFAULT_TIMEOUT = '5m';
export const MAX_TIMEOUT_MS = 86_400_000;
/**
 * Whether a step type of the flows registry can be a job's kind: an action (not a trigger or a control step), not
 * `action.command` or `action.http` (those are the kinds `command` and `http`), with the port `out` and at most `error` besides.
 */
export function isActionKind(type: string, ports: string[]): boolean {
    if (/^(trigger|control)\./.test(type) || type === 'action.command' || type === 'action.http') return false;
    return ports.includes('out') && ports.every((p) => p === 'out' || p === 'error');
}
export const BUILT_IN_KINDS = ['command', 'http', 'flow'] as const;
export const JOB_DEFINITION_KEYS = ['name', 'title', 'description', 'enabled', 'schedule', 'timeZone', 'interval', 'onEvent', 'filter', 'permissions', 'params', 'run', 'retry', 'timeout', 'overlap', 'notifyOnFailure', 'group', 'tags'] as const;
export const RUN_KEYS: Record<string, readonly string[]> = {
    command: ['type', 'commands', 'continueOnError'],
    http: ['type', 'method', 'url', 'headers', 'body', 'expectStatus'],
    flow: ['type', 'flow', 'input', 'wait'],
};
const PERMISSION_PATTERN = /^[A-Za-z0-9_.:*-]{1,100}$/;
const EVENT_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*(:([A-Za-z0-9_.-]+|\*))*$/;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const issue = (code: string, field: string, message: string): JobIssue => ({ code, field, message, severity: 'error' });

/** The problem of a 5-field cron expression (`*`, lists, ranges, steps; digits only), or undefined (as the flows plugin checks it). */
export function cronProblem(text: string): string | undefined {
    const ranges: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
    const fields = text.trim().split(/\s+/);
    if (fields.length !== 5) return 'a cron expression has 5 fields: minute hour day-of-month month day-of-week';
    for (let i = 0; i < 5; i++) {
        const [min, max] = ranges[i];
        if (!/^[0-9*/,-]+$/.test(fields[i])) return `field ${i + 1} may only hold digits, *, /, , and -`;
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
    try {
        CronExpressionParser.parse(text);
    } catch {
        return 'not a valid cron expression';
    }
    return undefined;
}

const DURATION_HELP = 'a duration such as 30s, 5m, 2h or 1d';

/** The keys of `run` a kind reads (a plugin's step type has `with`). */
export function runKeys(type: string): readonly string[] {
    return RUN_KEYS[type] ?? ['type', 'with'];
}

/**
 * Drops what is empty or undefined, turns a single `expectStatus` into a list and a bare list of tags into a clean one:
 * the stored shape. Unknown keys are kept (validation reports them).
 */
export function canonicalizeJob(raw: unknown): JobDefinition {
    const source = isObject(raw) ? raw : {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined || value === null || value === '') continue;
        if (Array.isArray(value) && value.length === 0 && key !== 'commands') continue;
        if (key === 'run' && isObject(value)) {
            const run: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(value)) {
                if (v === undefined || v === null || v === '') continue;
                if (k === 'expectStatus' && !Array.isArray(v)) run[k] = [v];
                else if (k === 'with' && isObject(v) && Object.keys(v).length === 0) continue;
                else if (k === 'headers' && isObject(v) && Object.keys(v).length === 0) continue;
                else run[k] = v;
            }
            out.run = run;
        } else if (key === 'retry' && isObject(value)) {
            const retry = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== ''));
            if (Object.keys(retry).length > 0) out.retry = retry;
        } else if (key === 'params' && Array.isArray(value)) {
            out.params = value.every((p) => isObject(p) && typeof p.name === 'string' && typeof p.type === 'string') ? canonicalizeParameters(value as ParameterDefinition[]) : value;
        } else out[key] = value;
    }
    return out as unknown as JobDefinition;
}

/** Checks a canonical definition; the issues are all errors except where noted. A definition is valid when none has severity `error`. */
export function validateJob(definition: JobDefinition, context: JobValidationContext = {}): JobIssue[] {
    const issues: JobIssue[] = [];
    const d = definition as unknown as Record<string, unknown>;
    for (const key of Object.keys(d)) if (!(JOB_DEFINITION_KEYS as readonly string[]).includes(key)) issues.push(issue('invalid_field', key, `${key} is not a setting of a job`));

    const text = (key: string, max: number): void => {
        const v = d[key];
        if (v !== undefined && (typeof v !== 'string' || v.length > max)) issues.push(issue('invalid_field', key, `${key} must be text of at most ${max} characters`));
    };
    if (typeof d.name !== 'string' || d.name === '') issues.push(issue('missing_field', 'name', 'name is required'));
    else if (!JOB_NAME_PATTERN.test(d.name) || RESERVED_JOB_NAMES.has(d.name)) issues.push(issue('invalid_field', 'name', `${d.name} is not a valid job name (lower case letters, digits and -, starting with a letter, at most 60; not ${[...RESERVED_JOB_NAMES].join(', ')})`));
    text('title', 200);
    text('description', 2000);
    text('group', 64);
    if (d.enabled !== undefined && typeof d.enabled !== 'boolean') issues.push(issue('invalid_field', 'enabled', 'enabled must be true or false'));
    if (d.notifyOnFailure !== undefined && typeof d.notifyOnFailure !== 'boolean') issues.push(issue('invalid_field', 'notifyOnFailure', 'notifyOnFailure must be true or false'));

    // When it runs: one of schedule, interval, onEvent, or none
    const whens = ['schedule', 'interval', 'onEvent'].filter((k) => d[k] !== undefined);
    if (whens.length > 1) issues.push(issue('invalid_field', whens[1], `set only one of schedule, interval and on_event (not ${whens.join(' and ')})`));
    if (d.timeZone !== undefined && d.schedule === undefined) issues.push(issue('invalid_field', 'timeZone', 'time_zone goes with schedule'));
    if (d.schedule !== undefined) {
        if (typeof d.schedule !== 'string') issues.push(issue('invalid_field', 'schedule', 'schedule must be a cron expression'));
        else {
            const problem = cronProblem(d.schedule);
            if (problem) issues.push(issue('invalid_field', 'schedule', `schedule must be a valid cron expression (${problem})`));
        }
    }
    if (d.timeZone !== undefined && !(typeof d.timeZone === 'string' && isValidTimeZone(d.timeZone))) issues.push(issue('invalid_field', 'timeZone', 'time_zone must be an IANA time zone such as Europe/Bucharest'));
    if (d.interval !== undefined) {
        const ms = typeof d.interval === 'string' ? parseInterval(d.interval) : null;
        if (ms === null) issues.push(issue('invalid_field', 'interval', `interval must be ${DURATION_HELP}`));
        else if (ms < MIN_INTERVAL_MS) issues.push(issue('invalid_field', 'interval', 'interval must be at least 10s'));
    }
    if (d.onEvent !== undefined && !(typeof d.onEvent === 'string' && d.onEvent.length <= 100 && EVENT_PATTERN.test(d.onEvent))) issues.push(issue('invalid_field', 'onEvent', 'on_event must be an event type such as job:failed, or a namespace such as user:*'));
    if (d.filter !== undefined) {
        if (d.onEvent === undefined) issues.push(issue('invalid_field', 'filter', 'filter goes with on_event'));
        else if (typeof d.filter !== 'string') issues.push(issue('invalid_field', 'filter', 'filter must be an expression'));
        else if (!context.flows) {
            if (!context.deferFlows) issues.push(issue('flows_required', 'filter', 'a filter needs the flows plugin (it evaluates the expression)'));
        } else {
            const problem = context.flows.checkExpression(d.filter);
            if (problem) issues.push(issue('invalid_expression', 'filter', `filter: ${problem}`));
        }
    }

    // permissions
    let permissions: string[] = [];
    if (d.permissions !== undefined) {
        if (!Array.isArray(d.permissions) || d.permissions.some((p) => typeof p !== 'string' || !PERMISSION_PATTERN.test(p))) issues.push(issue('invalid_field', 'permissions', 'permissions must be a list of permission names'));
        else permissions = d.permissions as string[];
    }
    const needs = (permission: string, why: string): void => {
        if (!permissions.includes(permission)) issues.push(issue('missing_field', 'permissions', `${why} needs ${permission} in permissions`));
    };

    // params
    for (const p of validateParameters(d.params, 'params')) issues.push(issue(p.code, p.field, p.message));
    if (Array.isArray(d.params) && (d.schedule !== undefined || d.interval !== undefined || d.onEvent !== undefined)) {
        for (const [i, p] of (d.params as Array<Record<string, unknown>>).entries()) {
            if (isObject(p) && p.required === true && (p.default === undefined || p.default === null)) {
                issues.push(issue('invalid_field', `params.${i}.required`, `${String(p.name)} is required and has no default, but a scheduled, interval or event run has no one to ask: give it a default`));
            }
        }
    }

    // run
    const run = d.run;
    if (run === undefined) issues.push(issue('missing_field', 'run', 'run is required'));
    else if (!isObject(run)) issues.push(issue('invalid_field', 'run', 'run must be an object with a type'));
    else {
        validateRun(run, issues, context, needs);
        checkTemplates(run, 'run', templateRoots(d, context), issues, context);
    }

    // retry, timeout, overlap, tags
    if (d.retry !== undefined) {
        if (!isObject(d.retry)) issues.push(issue('invalid_field', 'retry', 'retry must be an object { times, delay, strategy }'));
        else {
            const retry = d.retry;
            for (const key of Object.keys(retry)) if (!['times', 'delay', 'strategy'].includes(key)) issues.push(issue('invalid_field', `retry.${key}`, `retry.${key} is not a setting of retry`));
            if (retry.times !== undefined && !(Number.isInteger(retry.times) && (retry.times as number) >= 0 && (retry.times as number) <= 10)) issues.push(issue('invalid_field', 'retry.times', 'retry.times must be a whole number from 0 to 10'));
            if (retry.delay !== undefined && !(typeof retry.delay === 'string' && parseInterval(retry.delay) !== null)) issues.push(issue('invalid_field', 'retry.delay', `retry.delay must be ${DURATION_HELP}`));
            if (retry.strategy !== undefined && !['fixed', 'linear', 'exponential'].includes(String(retry.strategy))) issues.push(issue('invalid_field', 'retry.strategy', 'retry.strategy must be fixed, linear or exponential'));
        }
    }
    if (d.timeout !== undefined) {
        const ms = typeof d.timeout === 'string' ? parseInterval(d.timeout) : null;
        if (ms === null) issues.push(issue('invalid_field', 'timeout', `timeout must be ${DURATION_HELP}`));
        else if (ms > MAX_TIMEOUT_MS) issues.push(issue('invalid_field', 'timeout', 'timeout is at most 24h'));
    }
    if (d.overlap !== undefined && !['skip', 'queue', 'cancel'].includes(String(d.overlap))) issues.push(issue('invalid_field', 'overlap', 'overlap must be skip, queue or cancel'));
    if (d.tags !== undefined) {
        const tags = normalizeJobTags(d.tags);
        if ('error' in tags) issues.push(issue('invalid_field', 'tags', tags.error));
    }
    return issues;
}

function validateRun(run: Record<string, unknown>, issues: JobIssue[], context: JobValidationContext, needs: (permission: string, why: string) => void): void {
    const type = run.type;
    if (typeof type !== 'string' || type === '') {
        issues.push(issue('missing_field', 'run.type', 'run.type is required (command, http, flow or a step type)'));
        return;
    }
    const keys = runKeys(type);
    for (const key of Object.keys(run)) if (!keys.includes(key)) issues.push(issue('invalid_field', `run.${key}`, `run.${key} is not a setting of a ${type} job`));
    const field = (key: string) => `run.${key}`;
    if (type === 'command') {
        const commands = run.commands;
        if (!Array.isArray(commands) || commands.length === 0) issues.push(issue('missing_field', field('commands'), 'run.commands needs at least one command'));
        else if (commands.length > 50 || commands.some((c) => typeof c !== 'string' || c.trim() === '' || c.length > 4000)) issues.push(issue('invalid_field', field('commands'), 'run.commands must be a list of at most 50 command lines'));
        if (run.continueOnError !== undefined && typeof run.continueOnError !== 'boolean') issues.push(issue('invalid_field', field('continueOnError'), 'run.continue_on_error must be true or false'));
    } else if (type === 'http') {
        needs('http:request', 'an HTTP job');
        if (typeof run.url !== 'string' || run.url === '') issues.push(issue('missing_field', field('url'), 'run.url is required'));
        else {
            try {
                const url = new URL(run.url);
                if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
            } catch {
                issues.push(issue('invalid_field', field('url'), 'run.url must be an http or https URL'));
            }
        }
        if (run.method !== undefined && !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(String(run.method).toUpperCase())) issues.push(issue('invalid_field', field('method'), 'run.method must be GET, POST, PUT, PATCH, DELETE or HEAD'));
        if (run.headers !== undefined && !(isObject(run.headers) && Object.values(run.headers).every((v) => typeof v === 'string'))) issues.push(issue('invalid_field', field('headers'), 'run.headers must be an object of text values'));
        if (run.expectStatus !== undefined) {
            const ok = Array.isArray(run.expectStatus) && run.expectStatus.every((s) => (typeof s === 'number' && Number.isInteger(s) && s >= 100 && s <= 599) || (typeof s === 'string' && /^([1-5]xx|[1-5][0-9]{2})$/i.test(s)));
            if (!ok) issues.push(issue('invalid_field', field('expectStatus'), 'run.expect_status must be a list of statuses such as 200 or 2xx'));
        }
    } else if (type === 'flow') {
        needs('flows:run', 'a flow job');
        if (typeof run.flow !== 'string' || run.flow === '') issues.push(issue('missing_field', field('flow'), 'run.flow is required (the name of a flow)'));
        if (run.wait !== undefined && typeof run.wait !== 'boolean') issues.push(issue('invalid_field', field('wait'), 'run.wait must be true or false'));
        if (!context.flows && !context.deferFlows) issues.push(issue('flows_required', 'run.type', 'a flow job needs the flows plugin'));
    } else if (type.includes('.')) {
        if (!context.flows) {
            if (!context.deferFlows) issues.push(issue('flows_required', 'run.type', `${type} is a step of the flows plugin, which is not installed`));
            return;
        }
        const kind = context.flows.stepKind(type);
        if (!kind || /^(trigger|control)\./.test(type) || type === 'action.command' || type === 'action.http') issues.push(issue('invalid_field', 'run.type', `${type} is not a step type a job may run`));
        else if (!kind.available) issues.push(issue('invalid_field', 'run.type', `the step type ${type} is not available`));
        else if (!isActionKind(type, kind.ports)) issues.push(issue('invalid_field', 'run.type', `${type} branches on its ports: a job runs only actions (the port out, and error)`));
        else {
            for (const permission of kind.requiredPermissions) needs(permission, type);
            if (run.with !== undefined && !isObject(run.with)) issues.push(issue('invalid_field', 'run.with', 'run.with must be an object'));
            else for (const p of context.flows.checkStepConfig(type, (run.with as Record<string, unknown>) ?? {})) issues.push(issue('invalid_field', `run.with${p.field ? `.${p.field}` : ''}`, p.message));
        }
    } else issues.push(issue('invalid_field', 'run.type', `${type} is not a kind of job (command, http, flow or a step type such as messaging.send)`));
}

/** The names a template of this job may read: `secrets` only when the flows plugin is there, `event` only for an `on_event` job. */
function templateRoots(d: Record<string, unknown>, context: JobValidationContext): string[] {
    return ['params', 'job', 'run', ...(d.onEvent !== undefined ? ['event'] : []), ...(context.flows ? ['secrets'] : [])];
}

/** Checks every text below `run` as a template (it parses, reads only the allowed names); keys are not templates. */
function checkTemplates(value: unknown, field: string, allowed: string[], issues: JobIssue[], context: JobValidationContext): void {
    if (typeof value === 'string') {
        if (!value.includes('{{')) return;
        const error = checkTemplate(value);
        if (error) return void issues.push(issue('invalid_expression', field, `${field}: ${error.message} (position ${error.position})`));
        const roots = new Set<string>();
        for (const part of parseTemplate(value).parts) if ('node' in part) expressionRoots(part.node, roots);
        for (const root of roots) {
            if (allowed.includes(root)) continue;
            if (root === 'secrets' && !context.flows) {
                if (!context.deferFlows) issues.push(issue('flows_required', field, `${field}: secrets need the flows plugin`));
            } else issues.push(issue('invalid_expression', field, `${field}: ${root} is not available here (use ${allowed.join(', ')})`));
        }
    } else if (Array.isArray(value)) value.forEach((item, i) => checkTemplates(item, `${field}.${i}`, allowed, issues, context));
    else if (isObject(value)) for (const [key, item] of Object.entries(value)) checkTemplates(item, `${field}.${key}`, allowed, issues, context);
}

export const hasErrors = (issues: JobIssue[]): boolean => issues.some((i) => i.severity === 'error');

/** The kind a definition runs on (`run.type`). */
export const kindOf = (definition: JobDefinition): string => definition.run?.type ?? 'command';

/** The scheduler's job id of a runtime job. */
export const jobIdOf = (name: string): string => `def:${name}`;
export const nameOfJobId = (id: string): string => id.replace(/^def:/, '');
