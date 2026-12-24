import { CliActionError, FlowStepError, runHttpAction, type FlowStepContext, type FlowStepResult, type GuardedFetchFn } from '@qodalis/cli-server-abstractions';

export interface HttpStepDeps {
    /** The guarded client (default: the shared one); tests inject one that reaches a local server. */
    fetch?: GuardedFetchFn;
    /** The plugin setting `httpAllowedHosts` (empty: any public host). */
    allowedHosts: () => string[];
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** `action.http`: one call through the shared, SSRF-guarded HTTP action; its errors keep their codes. */
export function createHttpStep(deps: HttpStepDeps): (ctx: FlowStepContext) => Promise<FlowStepResult> {
    return async (ctx) => {
        const c = ctx.config;
        const headers: Record<string, string> = {};
        if (isObject(c.headers)) for (const [name, value] of Object.entries(c.headers)) if (value !== null && value !== undefined) headers[name] = typeof value === 'string' ? value : JSON.stringify(value);
        try {
            const result = await runHttpAction(
                { fetch: deps.fetch },
                {
                    method: typeof c.method === 'string' && c.method ? c.method : 'GET',
                    url: String(c.url ?? ''),
                    headers,
                    body: c.body,
                    expectStatus: Array.isArray(c.expectStatus) ? (c.expectStatus as Array<string | number>) : undefined,
                    allowedHosts: deps.allowedHosts(),
                    idempotencyKey: ctx.idempotencyKey,
                    timeoutMs: ctx.timeoutMs,
                },
                ctx.signal,
            );
            return { port: 'out', output: result };
        } catch (err) {
            if (err instanceof CliActionError) throw new FlowStepError(err.code, err.message, err.output);
            throw err;
        }
    };
}
