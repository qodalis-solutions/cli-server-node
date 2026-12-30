import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import type { AiModelInfo, IQdAiProvider } from './model';

/** How long the list of models of a connection is kept (spec section 2.1). */
export const MODELS_CACHE_MS = 10 * 60_000;

interface Cached {
    at: number;
    models: AiModelInfo[];
}

export interface AiProvidersOptions {
    /** The clock in milliseconds (tests). */
    now?: () => number;
}

/** The model providers of the plugins that joined (`registerProvider`) and the cache of the models each connection lists. */
export class AiProviders {
    private readonly byType = new Map<string, IQdAiProvider>();
    private readonly cache = new Map<string, Cached>();
    private readonly now: () => number;

    constructor(options: AiProvidersOptions = {}) {
        this.now = options.now ?? Date.now;
    }

    /** Adds a provider; one provider reads one connection type. */
    register(provider: IQdAiProvider): void {
        const taken = this.byType.get(provider.connectionType);
        if (taken) throw new Error(`the connection type ${provider.connectionType} already has a provider (${taken.type})`);
        this.byType.set(provider.connectionType, provider);
        this.invalidate();
    }

    /** The provider that reads the connection's type. */
    forConnection(connection: QdResolvedConnection): IQdAiProvider | undefined {
        return this.byType.get(connection.type);
    }

    all(): IQdAiProvider[] {
        return [...this.byType.values()];
    }

    /**
     * The models of a connection: the provider's list (cached 10 minutes per connection) with the manual models on top: a manual model replaces the one
     * with its id, the others come after. An empty list for a connection without a provider.
     */
    async models(connection: QdResolvedConnection, manual: AiModelInfo[]): Promise<AiModelInfo[]> {
        const provider = this.forConnection(connection);
        if (!provider) return [];
        let cached = this.cache.get(connection.name);
        if (!cached || this.now() - cached.at >= MODELS_CACHE_MS) {
            cached = { at: this.now(), models: await provider.models(connection) };
            this.cache.set(connection.name, cached);
        }
        const list = [...cached.models];
        for (const model of manual) {
            const at = list.findIndex((m) => m.id === model.id);
            if (at >= 0) list[at] = model;
            else list.push(model);
        }
        return list;
    }

    /** The last list a connection's provider gave (even an expired one), without asking: what a synchronous check reads. */
    cachedModels(connectionName: string): AiModelInfo[] | undefined {
        return this.cache.get(connectionName)?.models;
    }

    /** Forgets the cached lists (after a settings or connection change). */
    invalidate(): void {
        this.cache.clear();
    }
}
