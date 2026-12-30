import type { IQdAiProvider } from './model';
import { AiProviders } from './providers';

/** The service `ai` that other plugins get by name: the provider plugins register on it (the conversation loop and the rest of the API come with later tasks). */
export class AiService {
    readonly providers: AiProviders;

    constructor(providers: AiProviders = new AiProviders()) {
        this.providers = providers;
    }

    /** Adds a model provider (a provider plugin calls it from its `createPlugin`). */
    registerProvider(provider: IQdAiProvider): void {
        this.providers.register(provider);
    }
}
