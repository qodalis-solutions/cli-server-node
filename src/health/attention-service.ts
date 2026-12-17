import {
    CliAttentionItem,
    CliAttentionResult,
    ICliAttentionProvider,
    ICliAttentionService,
    ICliServiceHealth,
} from '@qodalis/cli-server-abstractions';

/** A contributor that takes longer is skipped. */
export const ATTENTION_PROVIDER_TIMEOUT_MS = 5000;
/** How long a result is reused. */
export const ATTENTION_CACHE_MS = 30_000;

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

    constructor(options: AttentionServiceOptions = {}) {
        this.timeoutMs = options.timeoutMs ?? ATTENTION_PROVIDER_TIMEOUT_MS;
        this.cacheMs = options.cacheMs ?? ATTENTION_CACHE_MS;
        this.now = options.now ?? Date.now;
    }

    register(provider: ICliAttentionProvider): void {
        this.providers.push(provider);
        this.cache = undefined;
    }

    async collectAsync(force = false): Promise<CliAttentionResult> {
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
            return items.map((i) => ({ ...i, source: i.source ?? provider.name }));
        } catch (err) {
            return [
                {
                    id: `attention:${provider.name}:unavailable`,
                    level: 'warning',
                    title: `${provider.name} could not be checked`,
                    detail: err instanceof Error ? err.message : String(err),
                    source: provider.name,
                },
            ];
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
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
