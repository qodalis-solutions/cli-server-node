import { createHash, createHmac } from 'crypto';
import type { FlowStepContext, FlowStepResult, ICliCache } from '@qodalis/cli-server-abstractions';

/** The cache namespace of step results (contract 35.6). */
export const STEP_CACHE_NAMESPACE = 'flows.steps';
/** A result whose JSON is larger than this (256 KB) is never stored. */
export const STEP_CACHE_MAX_BYTES = 256 * 1024;
export const STEP_CACHE_MAX_TTL_SECONDS = 86_400;

/**
 * Canonical JSON (contract 36): every object's keys sorted recursively by their UTF-8 bytes (Unicode code point order), no whitespace, strings escaped
 * as `JSON.stringify` does (`\"`, `\\`, `\b \f \n \r \t`, other control characters as lower case `\u00xx`, everything else raw), numbers as `JSON.stringify` writes them,
 * array order kept; a property whose value is undefined is left out.
 */
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** What the step is about to do, after templates and secrets are resolved (contract 36). */
export type StepCacheKind = 'http' | 'command';

/**
 * The canonical JSON of the request: for `http` `{ body, headers, method, url }` (`method` defaults to GET, `url` to the empty text, `body` to null; header
 * names lower-cased and sorted, values as the step sends them: text as is, anything else as JSON; names that collide once lower-cased are joined with `, `
 * in the order of their original names), for `command` `{ args, command, input }` (`args` and `input` null when absent).
 */
export function stepCacheRequest(kind: StepCacheKind, config: Record<string, unknown>): string {
    if (kind === 'command') return canonicalJson({ command: String(config.command ?? ''), args: config.args ?? null, input: config.input ?? null });
    const byName = new Map<string, Array<[string, string]>>();
    if (isObject(config.headers)) {
        for (const [name, value] of Object.entries(config.headers)) {
            if (value === null || value === undefined) continue;
            const lower = name.toLowerCase();
            byName.set(lower, [...(byName.get(lower) ?? []), [name, typeof value === 'string' ? value : JSON.stringify(value)]]);
        }
    }
    const headers: Record<string, string> = {};
    for (const [lower, list] of byName) headers[lower] = list.sort((a, b) => Buffer.compare(Buffer.from(a[0], 'utf8'), Buffer.from(b[0], 'utf8'))).map((e) => e[1]).join(', ');
    return canonicalJson({ method: typeof config.method === 'string' && config.method ? config.method : 'GET', url: String(config.url ?? ''), headers, body: config.body ?? null });
}

/**
 * The entry key inside the namespace: `<flowId>:<version>:<nodeId>:<lower case hex of HMAC-SHA-256>` (contract 39). The HMAC's key is the 32 bytes of the step
 * cache's key (`secret`, see {@link StepCacheKey}); its message is the UTF-8 bytes of the rendered key, a NUL byte, and the sha256 hex of the request's canonical
 * JSON. `version` is the flow version the run executes (0 for a draft); so a rotated secret, another URL or an edited draft never reads another request's
 * result (contract 36), and nobody who can only read the cache's key names can work out what a request was.
 */
export function stepCacheEntryKey(flowId: string, version: number, nodeId: string, key: string, request: string, secret: Buffer): string {
    return `${flowId}:${version}:${nodeId}:${createHmac('sha256', secret).update(`${key}\u0000${sha256(request)}`, 'utf8').digest('hex')}`;
}

/** The tag of every entry of a flow; publishing, disabling or deleting the flow deletes it. */
export const stepCacheTag = (flowId: string): string => `flow:${flowId}`;

export interface StepCacheDeps {
    /** The view of the namespace {@link STEP_CACHE_NAMESPACE}; undefined without a cache service (the step then just runs). */
    cache: () => ICliCache | undefined;
    /** The key the entry keys are keyed with ({@link StepCacheKey.get}); undefined (or a failure) means the step just runs, uncached. */
    key: () => Promise<Buffer | undefined>;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The call of this caller failed: the error is shared by the callers that waited on it, and each of them calls in turn (contract 40). */
class StepCallFailed extends Error {
    constructor(readonly original: unknown) {
        super(original instanceof Error ? original.message : String(original));
    }
}

/** The call of this caller succeeded but its result must not be stored (not the `out` port, no output, too large): thrown out of `getOrCreate` so nothing is kept. */
class StepResultNotStored extends Error {}

/** Whether a result is stored: a success on the `out` port with an output (not absent, not null) of at most 256 KB. */
const storable = (result: FlowStepResult): boolean =>
    'port' in result && result.port === 'out' && result.output !== undefined && result.output !== null && Buffer.byteLength(JSON.stringify(result.output) ?? '') <= STEP_CACHE_MAX_BYTES;

const hitOutput = (hit: unknown): FlowStepResult => ({ port: 'out', output: isObject(hit) ? { ...hit, cached: true } : { value: hit, cached: true } });

/**
 * Wraps the executor of `action.http` (GET) and `action.command` with the `cache: { key, ttlSeconds }` option: a hit skips the call and
 * answers the stored output with `cached: true`; a success with an output (not absent, not null) of at most 256 KB is stored under the key and the flow's tag. A debug run reads
 * but never stores. A cache that fails never fails the step.
 *
 * One call per key (contract 40): the call is the factory of `getOrCreate`, so concurrent first runs of one key (in this process by its single flight,
 * on other copies by the store's lock) make one call and the others answer its stored result. A call that fails is not stored: the callers that waited
 * on it call in turn, the next waiter first. The wait is bounded by the step's own timeout (`ctx.timeoutMs`: it is also the lock's time). A store that
 * cannot be reached does not take the lock (the cache runs the factory at once, uncached).
 */
export function withStepCache(execute: (ctx: FlowStepContext) => Promise<FlowStepResult>, deps: StepCacheDeps, kind: StepCacheKind = 'http'): (ctx: FlowStepContext) => Promise<FlowStepResult> {
    return async (ctx) => {
        const spec = ctx.config.cache;
        const cache = deps.cache();
        if (!isObject(spec) || !cache) return execute(ctx);
        const key = typeof spec.key === 'string' ? spec.key : undefined;
        const ttl = typeof spec.ttlSeconds === 'number' && Number.isInteger(spec.ttlSeconds) && spec.ttlSeconds >= 1 ? Math.min(spec.ttlSeconds, STEP_CACHE_MAX_TTL_SECONDS) : undefined;
        if (key === undefined || ttl === undefined) return execute(ctx);
        let secret: Buffer | undefined;
        try {
            secret = await deps.key();
        } catch (err) {
            ctx.logger.warn(`flows: reading the key of the step cache failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!secret) return execute(ctx);
        const entryKey = stepCacheEntryKey(ctx.flow.id, ctx.flow.version, ctx.nodeId, key, stepCacheRequest(kind, ctx.config), secret);
        const warn = (what: string, err: unknown) => ctx.logger.warn(`flows: ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
        if (ctx.debug) {
            // A debug run reads and never stores (and so never holds the lock)
            try {
                const hit = await cache.get<unknown>(entryKey);
                if (hit !== undefined) return hitOutput(hit);
            } catch (err) {
                warn('reading the step cache', err);
            }
            return execute(ctx);
        }
        const seconds = Math.max(1, Math.ceil((ctx.timeoutMs && ctx.timeoutMs > 0 ? ctx.timeoutMs : 300_000) / 1000));
        for (;;) {
            let called = false;
            let own: FlowStepResult | undefined;
            try {
                const value = await cache.getOrCreate<unknown>(
                    entryKey,
                    async () => {
                        called = true;
                        try {
                            own = await execute(ctx);
                        } catch (err) {
                            throw new StepCallFailed(err);
                        }
                        // Not stored: thrown out, the result travels in `own`
                        if (!storable(own)) throw new StepResultNotStored();
                        return (own as { output: unknown }).output;
                    },
                    { ttl, tags: [stepCacheTag(ctx.flow.id)], lockSeconds: seconds, factoryTimeout: seconds + 5 },
                );
                return called ? own! : hitOutput(value);
            } catch (err) {
                if (called) {
                    if (err instanceof StepCallFailed) throw err.original;
                    if (err instanceof StepResultNotStored) return own!;
                    // The call succeeded but the cache could not keep it: the step is served uncached; a call that did not finish in the cache's time fails the step
                    if (own !== undefined) {
                        warn('storing a step result in the cache', err);
                        return own;
                    }
                    throw err;
                }
                // A caller that waited on another's call: its result was not stored, so this one calls (without the lock: nothing will be stored)
                if (err instanceof StepResultNotStored) return execute(ctx);
                // The call of the caller it waited on failed: this one calls in turn (the next waiter), unless the run was cancelled meanwhile
                if (err instanceof StepCallFailed) {
                    if (ctx.signal.aborted) throw err.original;
                    continue;
                }
                warn('the step cache', err);
                return execute(ctx);
            }
        }
    };
}
