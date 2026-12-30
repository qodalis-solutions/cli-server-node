/**
 * The entry point of the ai-openai plugin (`qodalis.entry`, `builder.addPlugin`): the OpenAI-compatible model provider for the ai plugin. It adds the connection
 * type `openai` (kind `ai`: an API key, a base URL and, advanced, an organization and an Azure API version), the tester of that type and the provider on the
 * shared `ai` service. It has no settings of its own: the model is chosen in the ai plugin. The code option `fetch` replaces the global `fetch` (tests).
 */
import type { QdConfigSettingDefinition, QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import { AiProviderError, type AiService } from '@qodalis/server-plugin-ai';
import { OPENAI_DEFAULT_BASE_URL, listOpenAiModels, openAiProvider, scrubKey } from './provider';

/** The plugin, for `builder.addPlugin(entry, options)` (the Plugin store's record says it for an installed copy). */
export const plugin: QdPluginEntryInfo = {
    id: 'ai-openai',
    package: '@qodalis/server-plugin-ai-openai',
    title: 'AI: OpenAI',
    icon: '🤖',
    requires: { ai: '*' },
};

/** After the ai plugin (66), whose service it registers on. */
export const order = 67;

export const OPENAI_CONNECTION_TYPE = 'openai';

const fields: QdConfigSettingDefinition[] = [
    {
        key: 'apiKey',
        label: 'API key',
        description: 'The key of the API (platform.openai.com, or the key of the Azure resource). It is sent to the base URL below. Empty for a local server that takes none',
        type: 'secret',
        placeholder: 'sk-...',
    },
    {
        key: 'baseUrl',
        label: 'Base URL',
        description: 'Where the API is reached. Set it for an endpoint that copies the API (a local server, a gateway) or for Azure OpenAI (the deployment URL, with the API version below)',
        type: 'url',
        default: OPENAI_DEFAULT_BASE_URL,
        placeholder: OPENAI_DEFAULT_BASE_URL,
        endpoint: true,
    },
    {
        key: 'organization',
        label: 'Organization',
        description: 'The OpenAI organization (org-...) the usage is billed to; empty: the default one of the key',
        type: 'string',
        advanced: true,
    },
    {
        key: 'apiVersion',
        label: 'API version',
        description: 'Azure OpenAI only: the api-version of the requests, for example 2024-10-21. When set the key is sent in the api-key header',
        type: 'string',
        advanced: true,
    },
];

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const ai = context.services.get<AiService>('ai');
    if (!ai) throw new Error('the ai plugin is not loaded: add it before ai-openai');
    const fetchImpl = typeof context.options.fetch === 'function' ? (context.options.fetch as typeof fetch) : undefined;
    const provider = openAiProvider(fetchImpl ? { fetch: fetchImpl } : {});

    context.builder.addConnectionType?.({ id: OPENAI_CONNECTION_TYPE, title: 'OpenAI', kind: 'ai', fields });
    context.builder.addConnectionTester?.(OPENAI_CONNECTION_TYPE, async (connection) => {
        const started = Date.now();
        try {
            const models = await listOpenAiModels(connection, fetchImpl);
            return { ok: true, message: `${models.length} model${models.length === 1 ? '' : 's'} available`, latencyMs: Date.now() - started };
        } catch (error) {
            const key = typeof connection.settings.apiKey === 'string' ? connection.settings.apiKey : undefined;
            const message = error instanceof AiProviderError ? error.message : 'the API could not be reached';
            return { ok: false, message: scrubKey(message, key), latencyMs: Date.now() - started };
        }
    });
    ai.registerProvider(provider);
    return undefined;
}
