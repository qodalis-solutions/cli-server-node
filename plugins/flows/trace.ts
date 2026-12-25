import type { FlowStepTrace } from './store';

/** Contract 23.2: what a debug run records per step, and its limits. */
export const MAX_TRACE_BYTES = 64 * 1024;
export const MAX_TRACE_EVALUATIONS = 50;
export const MAX_TRACE_VALUE_CHARS = 2000;
export const MAX_TRACE_VARS_BYTES = 16 * 1024;
/** A paused debug run is cancelled after this long (`debug_timeout`). */
export const DEBUG_PAUSE_MS = 3_600_000;

export const newTrace = (): FlowStepTrace => ({ evaluations: [], mocked: false, events: [] });

const cut = (value: unknown): unknown => {
    const text = JSON.stringify(value);
    if (text === undefined || text.length <= MAX_TRACE_VALUE_CHARS) return value === undefined ? null : value;
    return `${text.slice(0, MAX_TRACE_VALUE_CHARS)}…`;
};

/**
 * Every template or expression of a step's config with the value it rendered to, in the order of the config: a string with `{{ }}` anywhere, and
 * a string field the type's schema marks `format: expression` at the top level.
 */
export function evaluationsOf(raw: unknown, rendered: unknown, schema?: Record<string, unknown>, mask: (v: unknown) => unknown = (v) => v): FlowStepTrace['evaluations'] {
    const out: FlowStepTrace['evaluations'] = [];
    const props = (schema?.properties ?? {}) as Record<string, { format?: string }>;
    const walk = (r: unknown, v: unknown, path: string, top: string | undefined): void => {
        if (out.length >= MAX_TRACE_EVALUATIONS) return;
        if (typeof r === 'string') {
            if (r.includes('{{') || (top !== undefined && top === path && props[top]?.format === 'expression')) out.push({ path, source: r, value: cut(mask(v)) });
        } else if (Array.isArray(r)) r.forEach((item, i) => walk(item, Array.isArray(v) ? v[i] : undefined, `${path}[${i}]`, undefined));
        else if (r && typeof r === 'object') for (const [k, item] of Object.entries(r)) walk(item, v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined, path ? `${path}.${k}` : k, path ? undefined : k);
    };
    walk(raw, rendered, '', undefined);
    return out;
}

/** The trace as saved: the variables cut at 16 KB, the whole at 64 KB (evaluations, then events, are dropped from the end), `truncated` set when something was cut. */
export function sealTrace(trace: FlowStepTrace, vars: Record<string, unknown> | undefined): FlowStepTrace {
    const sealed: FlowStepTrace = { ...trace };
    if (vars !== undefined) {
        sealed.vars = Buffer.byteLength(JSON.stringify(vars) ?? '{}') > MAX_TRACE_VARS_BYTES ? { truncated: true } : vars;
        if ((sealed.vars as { truncated?: boolean }).truncated) sealed.truncated = true;
    }
    while (Buffer.byteLength(JSON.stringify(sealed)) > MAX_TRACE_BYTES && (sealed.evaluations.length > 0 || sealed.events.length > 1)) {
        if (sealed.evaluations.length > 0) sealed.evaluations = sealed.evaluations.slice(0, Math.floor(sealed.evaluations.length / 2));
        else sealed.events = sealed.events.slice(0, Math.floor(sealed.events.length / 2) + 1);
        sealed.truncated = true;
    }
    return sealed;
}
