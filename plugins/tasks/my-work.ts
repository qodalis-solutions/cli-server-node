import type { Priority } from './model';
import { MY_WORK_KINDS } from './store';

/** One entry of My work (section 8). */
export interface MyWorkItem {
    kind: string;
    id: string;
    title: string;
    subtitle: string;
    url: string;
    dueAt: string | null;
    priority: Priority | null;
    state: string;
    source: string;
    createdAt: string;
}

/** Who a provider answers for. */
export interface MyWorkUser {
    userId?: string;
    userName?: string;
    permissions?: string[];
    can(permission: string): boolean;
}

/**
 * What another plugin registers with `tasks.myWork.register(...)` (the flows plugin: kind `approval`). `list` answers at most `limit`
 * items of the asked kinds, most urgent first; `count` the number of items per kind.
 */
export interface MyWorkProvider {
    source: string;
    kinds: string[];
    list(user: MyWorkUser, query: { kinds: string[]; limit: number }): Promise<MyWorkItem[]>;
    count(user: MyWorkUser): Promise<Record<string, number>>;
}

const KIND_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} took more than ${ms} ms`)), ms);
        timer.unref?.();
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** The providers of My work. A provider that fails or is slower than the limit is left out of the answer and named in `unavailable`. */
export class MyWorkRegistry {
    private readonly providers: MyWorkProvider[] = [];

    constructor(
        private readonly timeoutMs: number,
        private readonly warn: (message: string) => void = () => undefined,
    ) {}

    /** Registers a provider; returns the function that removes it. A source or a kind in use, or a kind of the tasks plugin, throws. */
    register(provider: MyWorkProvider): () => void {
        if (!provider || typeof provider.source !== 'string' || !KIND_PATTERN.test(provider.source)) throw new Error('a My work provider needs a source (lower-case letters, digits, - and _)');
        if (!Array.isArray(provider.kinds) || provider.kinds.length === 0) throw new Error(`the My work provider ${provider.source} needs kinds`);
        if (typeof provider.list !== 'function' || typeof provider.count !== 'function') throw new Error(`the My work provider ${provider.source} needs list and count`);
        if (this.providers.some((p) => p.source === provider.source)) throw new Error(`the My work source ${provider.source} is registered`);
        for (const kind of provider.kinds) {
            if (typeof kind !== 'string' || !KIND_PATTERN.test(kind)) throw new Error(`${String(kind)} is not a kind of My work`);
            if ((MY_WORK_KINDS as readonly string[]).includes(kind) || this.kinds().includes(kind)) throw new Error(`the My work kind ${kind} is taken`);
        }
        this.providers.push(provider);
        return () => {
            const i = this.providers.indexOf(provider);
            if (i >= 0) this.providers.splice(i, 1);
        };
    }

    kinds(): string[] {
        return this.providers.flatMap((p) => p.kinds);
    }

    sources(): string[] {
        return this.providers.map((p) => p.source);
    }

    /** The counts of every provider, each bounded in time (the menu badge): a provider that fails or is slow is named in `unavailable`. */
    async counts(user: MyWorkUser): Promise<{ totals: Record<string, number>; unavailable: string[] }> {
        const totals: Record<string, number> = {};
        const unavailable: string[] = [];
        await Promise.all(
            this.providers.map(async (p) => {
                try {
                    const counts = await within(Promise.resolve(p.count(user)), this.timeoutMs, `the My work provider ${p.source}`);
                    for (const k of p.kinds) totals[k] = Math.max(0, Number(counts?.[k]) || 0);
                } catch (err) {
                    unavailable.push(p.source);
                    this.warn(`tasks: ${err instanceof Error ? err.message : String(err)}`);
                }
            }),
        );
        return { totals, unavailable: unavailable.sort() };
    }

    /** The items and counts of the providers (all, or the one that owns `kind`), each bounded in time; the others still answer. */
    async collect(user: MyWorkUser, kind: string | undefined, limit: number): Promise<{ items: MyWorkItem[]; totals: Record<string, number>; unavailable: string[] }> {
        const asked = kind === undefined ? this.providers : this.providers.filter((p) => p.kinds.includes(kind));
        const items: MyWorkItem[] = [];
        const totals: Record<string, number> = {};
        const unavailable: string[] = [];
        await Promise.all(
            asked.map(async (p) => {
                try {
                    const kinds = kind === undefined ? p.kinds : [kind];
                    const [list, counts] = await within(Promise.all([p.list(user, { kinds, limit }), p.count(user)]), this.timeoutMs, `the My work provider ${p.source}`);
                    const mine = new Set(p.kinds);
                    for (const item of list) {
                        // A provider answers for its own kinds and source only
                        if (item && mine.has(item.kind) && kinds.includes(item.kind)) items.push({ ...item, source: p.source, priority: item.priority ?? null, dueAt: item.dueAt ?? null });
                    }
                    for (const k of p.kinds) totals[k] = Math.max(0, Number(counts?.[k]) || 0);
                } catch (err) {
                    unavailable.push(p.source);
                    this.warn(`tasks: ${err instanceof Error ? err.message : String(err)}`);
                }
            }),
        );
        return { items, totals, unavailable: unavailable.sort() };
    }
}
