/** Tasks for people (contract section 7c): the record, the outcomes and their rules. */
import { actorsEmpty, validateActors, validateParameters, type FlowActors, type ParameterDefinition } from '@qodalis/cli-server-abstractions';
import { parseDuration } from '../model';

export type FlowTaskStatus = 'open' | 'completed' | 'cancelled' | 'expired';

export interface FlowTaskOutcome {
    name: string;
    title?: string;
    /** How the Console draws the button. */
    style?: 'default' | 'primary' | 'danger';
}

export const DEFAULT_OUTCOMES: FlowTaskOutcome[] = [{ name: 'approve', title: 'Approve', style: 'primary' }, { name: 'reject', title: 'Reject', style: 'danger' }];
export const OUTCOME_NAME_PATTERN = /^[a-z][a-zA-Z0-9_]{0,39}$/;
/** Names a outcome may not take: they are ports or YAML keys of a step. */
export const RESERVED_OUTCOMES = new Set(['out', 'error', 'timeout', 'next', 'then', 'else', 'cases', 'default', 'retry', 'on_error', 'with', 'id', 'type', 'name', 'lane', 'title', 'description', 'actors', 'form', 'outcomes', 'due', 'remind']);
export const MAX_OUTCOMES = 10;
export const MAX_TASK_DURATION_MS = 30 * 86_400_000;

export interface FlowTaskRecord {
    id: string;
    runId: string;
    flowId: string;
    flowName: string;
    nodeId: string;
    visit: number;
    title: string;
    description: string | null;
    form: ParameterDefinition[];
    outcomes: FlowTaskOutcome[];
    actors: FlowActors;
    status: FlowTaskStatus;
    claimedBy: { id: string; name: string } | null;
    claimedAt: string | null;
    completedBy: { id: string; name: string } | null;
    completedAt: string | null;
    outcome: string | null;
    values: Record<string, unknown> | null;
    comment: string | null;
    dueAt: string | null;
    remindAt: string | null;
    createdAt: string;
}

/** The outcomes of a step's config: the written list, else approve and reject. */
export function outcomesOf(config: Record<string, unknown>): FlowTaskOutcome[] {
    return Array.isArray(config.outcomes) && config.outcomes.length ? (config.outcomes as FlowTaskOutcome[]) : DEFAULT_OUTCOMES;
}

/** The ports of a task step: one per outcome, `timeout` when `due` is set. */
export function taskPorts(config: Record<string, unknown>): string[] {
    const ports = outcomesOf(config).map((o) => (o && typeof o.name === 'string' ? o.name : '')).filter(Boolean);
    return config.due !== undefined && config.due !== null && config.due !== '' ? [...ports, 'timeout'] : ports;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The problems of the settings of a `human.task` node (as written: templates are checked when rendered). */
export function validateTaskConfig(config: Record<string, unknown>): Array<{ code: string; field: string; message: string }> {
    const out: Array<{ code: string; field: string; message: string }> = [];
    const add = (code: string, field: string, message: string) => out.push({ code, field, message });
    if (config.actors === undefined) add('missing_field', 'actors', 'a task needs actors: users, groups or a permission');
    else {
        for (const i of validateActors(config.actors, 'actors')) add(i.code, i.field, i.message);
        if (isObject(config.actors) && actorsEmpty(config.actors as FlowActors)) add('missing_field', 'actors', 'a task needs actors: users, groups or a permission');
    }
    for (const i of validateParameters(config.form, 'form')) add(i.code, i.field, i.message);
    if (config.outcomes !== undefined) {
        if (!Array.isArray(config.outcomes) || config.outcomes.length === 0 || config.outcomes.length > MAX_OUTCOMES) add('invalid_field', 'outcomes', `outcomes must be a list of 1 to ${MAX_OUTCOMES} outcomes`);
        else {
            const seen = new Set<string>();
            config.outcomes.forEach((o, i) => {
                if (!isObject(o) || typeof o.name !== 'string' || !OUTCOME_NAME_PATTERN.test(o.name)) return add('invalid_field', `outcomes.${i}.name`, 'an outcome name must match ^[a-z][a-zA-Z0-9_]{0,39}$');
                if (RESERVED_OUTCOMES.has(o.name)) add('invalid_field', `outcomes.${i}.name`, `${o.name} cannot be an outcome name (it is a port or a key of a step)`);
                else if (seen.has(o.name)) add('invalid_field', `outcomes.${i}.name`, `the outcome ${o.name} is used twice`);
                seen.add(o.name);
                if (o.title !== undefined && (typeof o.title !== 'string' || o.title.length > 100)) add('invalid_field', `outcomes.${i}.title`, 'title must be text of at most 100 characters');
                if (o.style !== undefined && !['default', 'primary', 'danger'].includes(String(o.style))) add('invalid_field', `outcomes.${i}.style`, 'style must be default, primary or danger');
            });
        }
    }
    for (const key of ['due', 'remind'] as const) {
        const v = config[key];
        if (v === undefined || v === null || v === '') continue;
        // The format of the duration is the generic check's; here only the limit
        if (typeof v === 'string' && !v.includes('{{') && (parseDuration(v) ?? 0) > MAX_TASK_DURATION_MS) add('invalid_field', key, `${key} is at most 30 days`);
    }
    return out;
}
