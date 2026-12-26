import { FlowStepError, type FlowStepContext, type FlowStepResult, type ICliCache } from '@qodalis/cli-server-abstractions';
import { STEP_CACHE_NAMESPACE } from './step-cache';

/** At most this many tags and this many keys in one step. */
export const CACHE_INVALIDATE_MAX = 50;

export interface CacheInvalidateDeps {
    /** The server's cache as plugins get it (the plugin service); undefined: the step is unavailable. */
    cache: () => ICliCache | undefined;
    /** The plugin option `cacheNamespaces`: namespaces besides `flows.steps` a flow may invalidate (default none). */
    namespaces: () => string[];
}

/** The namespaces a flow may invalidate: `flows.steps` and those of the option. */
export const allowedCacheNamespaces = (options: string[]): string[] => [STEP_CACHE_NAMESPACE, ...options.filter((n) => n !== STEP_CACHE_NAMESPACE)];

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : []);

/** `cache.invalidate`: deletes entries of a cache namespace by tag and by key (tags and keys are those of the namespace). */
export function createCacheInvalidateStep(deps: CacheInvalidateDeps): (ctx: FlowStepContext) => Promise<FlowStepResult> {
    return async (ctx) => {
        const namespace = String(ctx.config.namespace ?? '');
        // Checked again here: the definition may predate a change of the option
        if (!allowedCacheNamespaces(deps.namespaces()).includes(namespace)) throw new FlowStepError('namespace_not_allowed', `a flow may invalidate only ${allowedCacheNamespaces(deps.namespaces()).join(', ')}, not ${namespace}`);
        const tags = strings(ctx.config.tags);
        const keys = strings(ctx.config.keys);
        if (tags.length > CACHE_INVALIDATE_MAX || keys.length > CACHE_INVALIDATE_MAX) throw new FlowStepError('config_error', `at most ${CACHE_INVALIDATE_MAX} tags and ${CACHE_INVALIDATE_MAX} keys`);
        if (!tags.length && !keys.length) throw new FlowStepError('config_error', 'give tags or keys');
        const cache = deps.cache();
        if (!cache) throw new FlowStepError('step_unavailable', 'the server has no cache service');
        let view: ICliCache;
        let deleted = 0;
        try {
            view = cache.namespace(namespace);
            for (const tag of tags) deleted += await view.deleteByTag(tag);
            for (const key of keys) if (await view.delete(key)) deleted++;
        } catch (err) {
            throw new FlowStepError('cache_error', err instanceof Error ? err.message : String(err));
        }
        return { port: 'out', output: { namespace, deleted } };
    };
}
