import { AiError } from './errors';
import type { AiCompleteRequest, AiCompleteResult, AiCompletion, AiModelChoice } from './completion';
import type { AiCapabilities, IQdAiProvider } from './model';
import { AiProviders } from './providers';
import { SENTENCES } from './sentences';
import type { QdCaller } from '@qodalis/server-abstractions';

/**
 * The service `ai` that other plugins get by name: the provider plugins register on it, and any plugin can ask the assistant's model for one answer
 * (`complete`, with no tools) or what the model can do (`capabilities`).
 */
export class AiService {
    readonly providers: AiProviders;
    private completion?: AiCompletion;

    constructor(providers: AiProviders = new AiProviders()) {
        this.providers = providers;
    }

    /** Gives the service the model calls of the plugin (called once the plugin is configured). */
    bind(completion: AiCompletion): void {
        this.completion = completion;
    }

    /** Adds a model provider (a provider plugin calls it from its `createPlugin`). */
    registerProvider(provider: IQdAiProvider): void {
        this.providers.register(provider);
        // The first list of models is asked now, so that `capabilities` knows the model by the time it is needed
        void this.completion?.refresh();
    }

    /**
     * One model call without tools. It counts against the budget of `caller` and writes a usage row with `request.purpose`. With `schema` the answer
     * is parsed and checked (`structured`), with one repair call for a model that cannot answer in a schema by itself. Throws `AiCapabilityError`
     * when the request needs a capability the model lacks (naming it), and `AiError` (`not_configured`, `budget_user`, ...) otherwise.
     */
    complete(request: AiCompleteRequest, caller: QdCaller, signal?: AbortSignal): Promise<AiCompleteResult> {
        if (!this.completion) return Promise.reject(new AiError('not_configured', SENTENCES.notConfigured, 503));
        return this.completion.complete(request, caller, signal);
    }

    /** What the model can do; undefined when the assistant is not configured. */
    capabilities(model: AiModelChoice = 'assistant'): AiCapabilities | undefined {
        return this.completion?.capabilities(model);
    }

    /** Asks the provider for its models now (kept 10 minutes), so that `capabilities` is exact. */
    async refresh(): Promise<void> {
        await this.completion?.refresh();
    }
}
