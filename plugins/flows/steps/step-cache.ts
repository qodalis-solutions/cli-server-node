import { createHash } from 'crypto';
import type { FlowStepContext, FlowStepResult, ICliCache } from '@qodalis/cli-server-abstractions';

/** The cache namespace of step results (contract 35.6). */
export const STEP_CACHE_NAMESPACE = 'flows.steps';
/** A result whose JSON is larger than this (256 KB) is never stored. */
export const STEP_CACHE_MAX_BYTES = 256 * 1024;
export const STEP_CACHE_MAX_TTL_SECONDS = 86_400;

/** The entry key inside the namespace: `<flowId>:<nodeId>:<sha256 hex of the evaluated key>`. */
export function stepCacheEntryKey(flowId: string, nodeId: string, key: string): string {
    return `${flowId}:${nodeId}:${createHash('sha256').update(key, 'utf8').digest('hex')}`;
}

/** The tag of every entry of a flow; publishing, disabling or deleting the flow deletes it. */
export const stepCacheTag = (flowId: string): string => `flow:${flowId}`;

export interface StepCacheDeps {
    /** The view of the namespace {@link STEP_CACHE_NAMESPACE}; undefined without a cache service (the step then just runs). */
    cache: () => ICliCache | undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Wraps the executor of `action.http` (GET) and `action.command` with the `cache: { key, ttlSeconds }` option: a hit skips the call and
 * answers the stored output with `cached: true`; a success of at most 256 KB is stored under the key and the flow's tag. A debug run reads
 * but never stores. A cache that fails never fails the step.
 */
export function withStepCache(execute: (ctx: FlowStepContext) => Promise<FlowStepResult>, deps: StepCacheDeps): (ctx: FlowStepContext) => Promise<FlowStepResult> {
    return async (ctx) => {
        const spec = ctx.config.cache;
        const cache = deps.cache();
        if (!isObject(spec) || !cache) return execute(ctx);
        const key = typeof spec.key === 'string' ? spec.key : undefined;
        const ttl = typeof spec.ttlSeconds === 'number' && Number.isInteger(spec.ttlSeconds) && spec.ttlSeconds >= 1 ? Math.min(spec.ttlSeconds, STEP_CACHE_MAX_TTL_SECONDS) : undefined;
        if (key === undefined || ttl === undefined) return execute(ctx);
        const entryKey = stepCacheEntryKey(ctx.flow.id, ctx.nodeId, key);
        try {
            const hit = await cache.get<unknown>(entryKey);
            if (hit !== undefined) return { port: 'out', output: isObject(hit) ? { ...hit, cached: true } : { value: hit, cached: true } };
        } catch (err) {
            ctx.logger.warn(`flows: reading the step cache failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        const result = await execute(ctx);
        if (!ctx.debug && 'port' in result && result.port === 'out' && result.output !== undefined && Buffer.byteLength(JSON.stringify(result.output) ?? '') <= STEP_CACHE_MAX_BYTES) {
            try {
                await cache.set(entryKey, result.output, { ttl, tags: [stepCacheTag(ctx.flow.id)] });
            } catch (err) {
                ctx.logger.warn(`flows: storing a step result in the cache failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return result;
    };
}
