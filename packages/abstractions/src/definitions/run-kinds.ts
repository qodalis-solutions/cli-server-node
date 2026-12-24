/**
 * The three kinds of "what to run" a runtime job and a custom action share: `command`, `http` and `flow`. One check of their fields,
 * so a job and an action accept exactly the same `run`. Texts may be templates (`{{ ... }}`): a URL or method with a template is
 * checked after it is rendered, not here. Dependency-free.
 */

export const RUN_KIND_TYPES = ['command', 'http', 'flow'] as const;
export const RUN_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] as const;
export const MAX_RUN_COMMANDS = 50;

export interface RunKindIssue {
    code: string;
    field: string;
    message: string;
    severity: 'error';
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const issue = (code: string, field: string, message: string): RunKindIssue => ({ code, field, message, severity: 'error' });

/** The problems of the fields of a `command`, `http` or `flow` run (`run.type` itself is the caller's to check). `field` prefixes the paths. */
export function validateRunKind(run: Record<string, unknown>, field = 'run'): RunKindIssue[] {
    const out: RunKindIssue[] = [];
    const at = (key: string) => `${field}.${key}`;
    if (run.type === 'command') {
        const commands = run.commands;
        if (!Array.isArray(commands) || commands.length === 0) out.push(issue('missing_field', at('commands'), 'run.commands needs at least one command'));
        else if (commands.length > MAX_RUN_COMMANDS || commands.some((c) => typeof c !== 'string' || c.trim() === '' || c.length > 4000)) out.push(issue('invalid_field', at('commands'), `run.commands must be a list of at most ${MAX_RUN_COMMANDS} command lines`));
        if (run.continueOnError !== undefined && typeof run.continueOnError !== 'boolean') out.push(issue('invalid_field', at('continueOnError'), 'run.continue_on_error must be true or false'));
    } else if (run.type === 'http') {
        if (typeof run.url !== 'string' || run.url.trim() === '') out.push(issue('missing_field', at('url'), 'run.url is required'));
        else if (!run.url.includes('{{')) {
            try {
                const url = new URL(run.url);
                if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
            } catch {
                out.push(issue('invalid_field', at('url'), 'run.url must be an http or https URL'));
            }
        }
        if (run.method !== undefined && !(typeof run.method === 'string' && (run.method.includes('{{') || (RUN_HTTP_METHODS as readonly string[]).includes(run.method.toUpperCase())))) out.push(issue('invalid_field', at('method'), `run.method must be ${RUN_HTTP_METHODS.join(', ')}`));
        if (run.headers !== undefined && !(isObject(run.headers) && Object.values(run.headers).every((v) => typeof v === 'string'))) out.push(issue('invalid_field', at('headers'), 'run.headers must be an object of text values'));
        if (run.expectStatus !== undefined) {
            const ok = Array.isArray(run.expectStatus) && run.expectStatus.every((s) => (typeof s === 'number' && Number.isInteger(s) && s >= 100 && s <= 599) || (typeof s === 'string' && /^([1-5]xx|[1-5][0-9]{2})$/i.test(s)));
            if (!ok) out.push(issue('invalid_field', at('expectStatus'), 'run.expect_status must be a list of statuses such as 200 or 2xx'));
        }
    } else if (run.type === 'flow') {
        if (typeof run.flow !== 'string' || run.flow.trim() === '') out.push(issue('missing_field', at('flow'), 'run.flow is required (the name of a flow)'));
        if (run.input !== undefined && !isObject(run.input)) out.push(issue('invalid_field', at('input'), 'run.input must be an object'));
        if (run.wait !== undefined && typeof run.wait !== 'boolean') out.push(issue('invalid_field', at('wait'), 'run.wait must be true or false'));
    }
    return out;
}
