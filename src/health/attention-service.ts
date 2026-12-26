import {
    CliAttentionItem,
    CliAttentionItemInput,
    CliAttentionResult,
    ICliAttentionProvider,
    ICliAttentionService,
    ICliCache,
    ICliServiceHealth,
} from '@qodalis/cli-server-abstractions';

/** A contributor that takes longer is skipped. */
export const ATTENTION_PROVIDER_TIMEOUT_MS = 5000;
/** How long a result is reused. */
export const ATTENTION_CACHE_MS = 30_000;

/** The key of the list in the cache (the namespace `attention`, this machine's cache). */
export const ATTENTION_CACHE_KEY = 'items';

export interface AttentionServiceOptions {
    timeoutMs?: number;
    cacheMs?: number;
    now?: () => number;
}

/**
 * Aggregates the contributors' items: errors first, then newest first. A contributor that throws or takes over
 * `timeoutMs` is skipped and listed as a warning "<name> could not be checked". Cached per process.
 */
export class CliAttentionService implements ICliAttentionService {
    private readonly providers: ICliAttentionProvider[] = [];
    private readonly timeoutMs: number;
    private readonly cacheMs: number;
    private readonly now: () => number;
    private cache?: { at: number; result: CliAttentionResult };
    private inflight?: Promise<CliAttentionResult>;
    private cacheOf?: () => ICliCache | undefined;

    /**
     * Keeps the list in the cache (`cache.local`, the namespace `attention`; about this machine's health, so never shared) instead of in this object:
     * `getOrCreate` is the single flight, a registration or a forced read drops it (contract 35.5).
     */
    useCache(cache: () => ICliCache | undefined): void {
        this.cacheOf = cache;
    }

    constructor(options: AttentionServiceOptions = {}) {
        this.timeoutMs = options.timeoutMs ?? ATTENTION_PROVIDER_TIMEOUT_MS;
        this.cacheMs = options.cacheMs ?? ATTENTION_CACHE_MS;
        this.now = options.now ?? Date.now;
    }

    register(provider: ICliAttentionProvider): void {
        this.providers.push(provider);
        this.cache = undefined;
        void this.cacheOf?.()?.delete(ATTENTION_CACHE_KEY).catch(() => undefined);
    }

    async collectAsync(force = false): Promise<CliAttentionResult> {
        const kept = this.cacheOf?.();
        if (kept) {
            if (force) await kept.delete(ATTENTION_CACHE_KEY);
            return kept.getOrCreate<CliAttentionResult>(ATTENTION_CACHE_KEY, () => this.collect(), { ttl: this.cacheMs / 1000 });
        }
        if (!force && this.cache && this.now() - this.cache.at < this.cacheMs) return this.cache.result;
        if (!force && this.inflight) return this.inflight;
        const run = this.collect().then((result) => {
            this.cache = { at: this.now(), result };
            return result;
        });
        this.inflight = run;
        try {
            return await run;
        } finally {
            if (this.inflight === run) this.inflight = undefined;
        }
    }

    private async collect(): Promise<CliAttentionResult> {
        const lists = await Promise.all(this.providers.map((p) => this.read(p)));
        const items = lists.flat();
        // Errors first, then newest first (no time last); the sort is stable
        items.sort((a, b) => Number(b.level === 'error') - Number(a.level === 'error') || timeOf(b) - timeOf(a));
        return { items, generatedAt: new Date(this.now()).toISOString() };
    }

    private async read(provider: ICliAttentionProvider): Promise<CliAttentionItem[]> {
        const controller = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        try {
            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new Error(`timed out after ${this.timeoutMs} ms`));
                }, this.timeoutMs);
            });
            const items = await Promise.race([Promise.resolve().then(() => provider.getAsync(controller.signal)), timeout]);
            return (items ?? []).map((i) => normalize(i, provider.name));
        } catch {
            // No detail: a contributor's error message may carry what the host would not show (as .NET and Python)
            return [
                {
                    id: `attention:${provider.name}`,
                    level: 'warning',
                    title: `${provider.name} could not be checked`,
                    source: provider.name,
                },
            ];
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
}

/** The item as served: the unset optional fields (null or undefined) left out, `source` always there. */
function normalize(i: CliAttentionItemInput, source: string): CliAttentionItem {
    const item: CliAttentionItem = { id: i.id, level: i.level, title: i.title, source: '' };
    if (i.detail != null) item.detail = i.detail;
    if (i.count != null) item.count = i.count;
    if (i.time != null) item.time = i.time;
    if (i.path != null) item.path = i.path;
    item.source = i.source || source;
    return item;
}

function timeOf(item: CliAttentionItem): number {
    const t = item.time ? Date.parse(item.time) : NaN;
    return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/** The built-in contributor of the outside services: one `error` item per failing service. */
export function serviceAttentionProvider(health: ICliServiceHealth): ICliAttentionProvider {
    return {
        name: 'services',
        getAsync: () =>
            health
                .list()
                .filter((s) => s.state === 'failing')
                .map((s) => ({
                    id: `service:${s.id}`,
                    level: 'error' as const,
                    title: `${s.name} failing`,
                    ...(s.lastError ? { detail: s.lastError } : {}),
                    ...(s.lastFailureAt ? { time: s.lastFailureAt } : {}),
                    source: 'services',
                })),
    };
}
