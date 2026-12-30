/**
 * The entry point of the ai-anthropic plugin (`qodalis.entry`, `builder.addPlugin`): the Anthropic model provider for the ai plugin. It adds the connection
 * type `anthropic` (kind `ai`: an API key and, advanced, a base URL), the tester of that type and the provider on the shared `ai` service. It has no settings
 * of its own: the model is chosen in the ai plugin. The code option `fetch` replaces the global `fetch` (tests).
 */
import type { QdConfigSettingDefinition, QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import { AiProviderError, type AiService } from '@qodalis/server-plugin-ai';
import { ANTHROPIC_DEFAULT_BASE_URL, anthropicProvider, listAnthropicModels, scrubKey } from './provider';

/** The plugin, for `builder.addPlugin(entry, options)` (the Plugin store's record says it for an installed copy). */
export const plugin: QdPluginEntryInfo = {
    id: 'ai-anthropic',
    package: '@qodalis/server-plugin-ai-anthropic',
    title: 'AI: Anthropic',
    icon: '🧠',
    requires: { ai: '*' },
};

/** After the ai plugin (66), whose service it registers on. */
export const order = 67;

export const ANTHROPIC_CONNECTION_TYPE = 'anthropic';

const fields: QdConfigSettingDefinition[] = [
    {
        key: 'apiKey',
        label: 'API key',
        description: 'The key of the Anthropic API (console.anthropic.com). It is sent to the base URL below',
        type: 'secret',
        placeholder: 'sk-ant-...',
        validation: { required: true },
    },
    {
        key: 'baseUrl',
        label: 'Base URL',
        description: `Where the API is reached; empty: ${ANTHROPIC_DEFAULT_BASE_URL}. Set it for a gateway or proxy that speaks the same API`,
        type: 'url',
        placeholder: ANTHROPIC_DEFAULT_BASE_URL,
        advanced: true,
        endpoint: true,
    },
];

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const ai = context.services.get<AiService>('ai');
    if (!ai) throw new Error('the ai plugin is not loaded: add it before ai-anthropic');
    const fetchImpl = typeof context.options.fetch === 'function' ? (context.options.fetch as typeof fetch) : undefined;
    const provider = anthropicProvider(fetchImpl ? { fetch: fetchImpl } : {});

    context.builder.addConnectionType?.({ id: ANTHROPIC_CONNECTION_TYPE, title: 'Anthropic', kind: 'ai', fields });
    context.builder.addConnectionTester?.(ANTHROPIC_CONNECTION_TYPE, async (connection) => {
        const started = Date.now();
        try {
            const models = await listAnthropicModels(connection, fetchImpl);
            return { ok: true, message: `${models.length} model${models.length === 1 ? '' : 's'} available`, latencyMs: Date.now() - started };
        } catch (error) {
            const key = typeof connection.settings.apiKey === 'string' ? connection.settings.apiKey : undefined;
            const message = error instanceof AiProviderError ? error.message : 'the Anthropic API could not be reached';
            return { ok: false, message: scrubKey(message, key), latencyMs: Date.now() - started };
        }
    });
    ai.registerProvider(provider);
    return undefined;
}
