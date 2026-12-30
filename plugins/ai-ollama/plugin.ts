/**
 * The entry point of the ai-ollama plugin (`qodalis.entry`, `builder.addPlugin`): the Ollama model provider for the ai plugin. It adds the connection type
 * `ollama` (kind `ai`: a base URL and an optional API key for a protected or hosted endpoint), the tester of that type and the provider on the shared `ai`
 * service. It has no settings of its own: the model is chosen in the ai plugin. The code option `fetch` replaces the global `fetch` (tests).
 */
import type { QdConfigSettingDefinition, QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import { AiProviderError, type AiService } from '@qodalis/server-plugin-ai';
import { OLLAMA_DEFAULT_BASE_URL, listOllamaTags, ollamaProvider, scrubKey } from './provider';

/** The plugin, for `builder.addPlugin(entry, options)` (the Plugin store's record says it for an installed copy). */
export const plugin: QdPluginEntryInfo = {
    id: 'ai-ollama',
    package: '@qodalis/server-plugin-ai-ollama',
    title: 'AI: Ollama',
    icon: '🦙',
    requires: { ai: '*' },
};

/** After the ai plugin (66), whose service it registers on. */
export const order = 67;

export const OLLAMA_CONNECTION_TYPE = 'ollama';

const fields: QdConfigSettingDefinition[] = [
    {
        key: 'baseUrl',
        label: 'Base URL',
        description: 'Where Ollama is reached: the address of its server (the default is a server on this machine), or https://ollama.com for the hosted API',
        type: 'url',
        default: OLLAMA_DEFAULT_BASE_URL,
        placeholder: OLLAMA_DEFAULT_BASE_URL,
        endpoint: true,
    },
    {
        key: 'apiKey',
        label: 'API key',
        description: 'Only for a protected or hosted endpoint (an Ollama API key, or the token of a proxy in front of Ollama). It is sent to the base URL above as a bearer token. Empty for a local server, which takes none',
        type: 'secret',
    },
    {
        key: 'contextLength',
        label: 'Context length',
        description: 'The context size, in tokens, the assistant may fill and that is sent to Ollama as num_ctx. Empty: the size the Ollama server applies (OLLAMA_CONTEXT_LENGTH, its app setting or the model file) when it says it, else the model\'s own length up to 32768. Set it when the server does not say its size. A larger size needs more memory, and a size that differs from the one a loaded model uses reloads it',
        type: 'number',
        advanced: true,
        validation: { min: 512 },
    },
];

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const ai = context.services.get<AiService>('ai');
    if (!ai) throw new Error('the ai plugin is not loaded: add it before ai-ollama');
    const fetchImpl = typeof context.options.fetch === 'function' ? (context.options.fetch as typeof fetch) : undefined;
    const provider = ollamaProvider(fetchImpl ? { fetch: fetchImpl } : {});

    context.builder.addConnectionType?.({ id: OLLAMA_CONNECTION_TYPE, title: 'Ollama', kind: 'ai', fields });
    context.builder.addConnectionTester?.(OLLAMA_CONNECTION_TYPE, async (connection) => {
        const started = Date.now();
        try {
            const models = await listOllamaTags(connection, fetchImpl);
            return { ok: true, message: `${models.length} model${models.length === 1 ? '' : 's'} available`, latencyMs: Date.now() - started };
        } catch (error) {
            const key = typeof connection.settings.apiKey === 'string' ? connection.settings.apiKey : undefined;
            const message = error instanceof AiProviderError ? error.message : 'Ollama could not be reached';
            return { ok: false, message: scrubKey(message, key), latencyMs: Date.now() - started };
        }
    });
    ai.registerProvider(provider);
    return undefined;
}
