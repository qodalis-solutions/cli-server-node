import { FlowStepError, type FlowStepContext, type FlowStepResult } from '@qodalis/cli-server-abstractions';
import { isTruthy, toText } from '../expression';
import { parseDuration } from '../model';

/** The longest a `control.wait` may wait. */
export const MAX_WAIT_MS = 30 * 86_400_000;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

type Executor = (ctx: FlowStepContext) => Promise<FlowStepResult>;

/** The control steps (their config is rendered and checked by the engine before they run). */
export const CONTROL_EXECUTORS: Record<string, Executor> = {
    'control.set': async ({ config }) => {
        const values = isObject(config.values) ? config.values : {};
        return { port: 'out', output: values, vars: values };
    },

    'control.if': async ({ config }) => {
        const result = isTruthy(config.condition);
        return { port: result ? 'true' : 'false', output: { result } };
    },

    'control.switch': async ({ config }) => {
        const cases = Array.isArray(config.cases) ? config.cases.filter((c): c is string => typeof c === 'string') : [];
        const text = toText(config.value);
        return cases.includes(text) ? { port: `case:${text}`, output: { matched: text } } : { port: 'default', output: { matched: 'default' } };
    },

    'control.wait': async ({ config, now }) => {
        const hasDuration = config.duration !== undefined && config.duration !== null && config.duration !== '';
        const hasUntil = config.until !== undefined && config.until !== null && config.until !== '';
        if (hasDuration === hasUntil) throw new FlowStepError('config_error', 'control.wait needs exactly one of duration and until');
        const current = now();
        let at: number;
        if (hasDuration) {
            const ms = parseDuration(config.duration);
            if (ms === undefined) throw new FlowStepError('config_error', 'duration must be a duration such as 30s, 5m or 1.5h');
            at = current.getTime() + ms;
        } else {
            at = typeof config.until === 'string' ? Date.parse(config.until) : NaN;
            if (Number.isNaN(at)) throw new FlowStepError('config_error', 'until must be an ISO date and time');
        }
        if (at - current.getTime() > MAX_WAIT_MS) throw new FlowStepError('config_error', 'a wait is at most 30 days');
        // A time in the past resumes at once
        if (at <= current.getTime()) return { port: 'out', output: { resumedAt: current.toISOString() } };
        return { wait: { until: new Date(at).toISOString() } };
    },

    'control.end': async ({ config }) => ({ end: 'completed', output: config.output === undefined ? null : config.output }),

    'control.fail': async ({ config }) => ({ end: 'failed', error: { code: 'failed', message: typeof config.message === 'string' ? config.message : String(config.message ?? 'failed') } }),
};
