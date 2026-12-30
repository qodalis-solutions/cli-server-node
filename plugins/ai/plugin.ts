/**
 * The entry point of the ai plugin (`qodalis.entry`, `builder.addPlugin`): the core of the AI assistant. It owns the contract of a model provider, the
 * registry the provider plugins (`ai-anthropic`, `ai-openai`, `ai-ollama`) join through the plugin service `ai`, the conversation stores and the
 * settings. With a `database` setting it keeps conversations in that database of the databases plugin; without one, in memory. The users plugin says who
 * the accounts are. The conversation loop and the API come with later parts of the plan.
 */
import express from 'express';
import { addConfigHints, type QdConfigSettingDefinition, type QdConfigValue, type QdPluginContext, type QdPluginEntryInfo, type QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { QdDatabases } from '@qodalis/server-plugin-databases';
import { AI_PREFIX, AI_SERVICE, type AiModelInfo } from './model';
import { MemoryAiStore } from './memory-store';
import { SqlAiStore } from './sql-store';
import { AiService } from './service';
import type { AiStore } from './store';

export const plugin: QdPluginEntryInfo = {
    id: 'ai',
    package: '@qodalis/server-plugin-ai',
    title: 'AI assistant',
    icon: '✨',
    optional: { databases: '*', users: '*' },
    provides: ['ai'],
};

/** After the users and databases plugins, before the provider plugins (67). */
export const order = 66;

export const settings: QdConfigSettingDefinition[] = [
    {
        key: 'connection',
        label: 'Model provider',
        description: 'The connection to the model provider (kind ai: Anthropic, OpenAI-compatible, Ollama). The conversation and the results of tools are sent to it',
        type: 'connection',
        connection: { kind: 'ai' },
        required: true,
    },
    { key: 'model', label: 'Model', description: 'The model of the assistant; it must support tools', type: 'string', required: true, validation: { max: 200 } },
    { key: 'smallModel', label: 'Small model', description: 'The model for titles, summaries and short completions; empty: the model of the assistant', type: 'string', validation: { max: 200 } },
    { key: 'effort', label: 'Effort', description: 'How much a model that reasons thinks: low, medium or high', type: 'enum', default: 'medium', validation: { options: ['low', 'medium', 'high'] } },
    {
        key: 'models',
        label: 'Manual models',
        description: 'Models added or corrected by hand: a list of { id, title?, capabilities }; they win over the ones the provider and the built-in table give',
        type: 'json',
        default: [],
    },
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps conversations and usage; empty: the default SQL connection. Without a database they are kept in memory (lost on a restart)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)' },
        requiresRestart: true,
    },
    { key: 'instructions', label: 'Instructions', description: 'Text added to the instructions of the assistant', type: 'string', default: '', validation: { max: 8000 } },
    { key: 'tools', label: 'Tools', description: 'The tools the assistant may use (names, a trailing * allowed); empty: all', type: 'string[]', default: [] },
    { key: 'exclude', label: 'Excluded tools', description: 'Tools the assistant may not use (names, a trailing * allowed); applied after the allow-list', type: 'string[]', default: [] },
    { key: 'alwaysAsk', label: 'Always ask', description: 'Tools that ask for approval even when they only read', type: 'string[]', default: [] },
    { key: 'shell', label: 'Shell', description: 'The assistant may run shell commands (each one asks for approval)', type: 'boolean', default: false },
    { key: 'maxSteps', label: 'Steps per turn', description: 'The most model calls in one turn', type: 'number', default: 25, validation: { min: 1, max: 200 } },
    { key: 'dailyTokensPerUser', label: 'Daily tokens per person', description: 'Billable tokens one person may use a UTC day; 0: no limit', type: 'number', default: 2000000, validation: { min: 0 } },
    { key: 'monthlyTokens', label: 'Monthly tokens', description: 'Billable tokens the whole server may use a UTC month; 0: no limit', type: 'number', default: 0, validation: { min: 0 } },
    { key: 'retentionDays', label: 'Retention', description: 'Conversations not updated for this many days are deleted; 0: keep them', type: 'number', default: 90, validation: { min: 0, max: 36500 } },
];

const CAPABILITY_FLAGS = ['tools', 'parallelTools', 'streaming', 'images', 'files', 'reasoning', 'structuredOutput', 'promptCaching'] as const;

/** The reason a manual models value is not valid, or undefined. */
function validateModels(value: QdConfigValue): string | undefined {
    if (!Array.isArray(value)) return undefined;
    for (const [i, row] of (value as unknown[]).entries()) {
        const r = row as { id?: unknown; capabilities?: Record<string, unknown> } | null;
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id.trim()) return `models[${i}] needs an id`;
        const caps = r.capabilities;
        if (!caps || typeof caps !== 'object') return `models[${i}] (${r.id}) needs capabilities`;
        for (const flag of CAPABILITY_FLAGS) if (typeof caps[flag] !== 'boolean') return `models[${i}] (${r.id}): capability ${flag} must be true or false`;
        for (const n of ['contextWindow', 'maxOutput'] as const) if (typeof caps[n] !== 'number' || !(caps[n] as number > 0)) return `models[${i}] (${r.id}): capability ${n} must be a positive number`;
    }
    return undefined;
}

addConfigHints(settings, {
    connection: { group: 'Model' },
    model: { group: 'Model', choices: { provider: 'ai.models', allowCustom: true } },
    smallModel: { group: 'Model', choices: { provider: 'ai.models', allowCustom: true } },
    effort: { group: 'Model' },
    models: { group: 'Model', advanced: true, validate: validateModels },
    database: { group: 'Storage' },
    instructions: { group: 'Behaviour', advanced: true, editor: 'multiline' },
    tools: { group: 'Tools', advanced: true },
    exclude: { group: 'Tools', advanced: true },
    alwaysAsk: { group: 'Tools', advanced: true },
    shell: { group: 'Tools' },
    maxSteps: { group: 'Limits', unit: 'calls' },
    dailyTokensPerUser: { group: 'Limits', unit: 'tokens' },
    monthlyTokens: { group: 'Limits', unit: 'tokens' },
    retentionDays: { group: 'Limits', unit: 'days' },
});

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    if (!context.connections) throw new Error('the ai plugin needs the connections of the server (a server before them cannot run it)');
    const connections = context.connections;
    const service = new AiService();
    const manualModels = (): AiModelInfo[] => {
        const raw = provider.value('settings', 'models');
        return Array.isArray(raw) ? (raw as unknown[]).filter((m): m is AiModelInfo => !!m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string').map((m) => ({ ...m, listed: 'manual' as const })) : [];
    };
    const configured = () => connections.forSetting('connection');

    // The model that answers needs tools: a model the lists know without them is refused, naming the capability
    const toolsCheck = (value: QdConfigValue): string | undefined => {
        if (typeof value !== 'string' || !value.trim()) return undefined;
        const id = value.trim();
        const named = configured()?.name;
        const known = manualModels().find((m) => m.id === id) ?? (named ? service.providers.cachedModels(named)?.find((m) => m.id === id) : undefined);
        return known && known.capabilities.tools === false ? `${id} cannot be the assistant model: it has no tools capability (tools is false)` : undefined;
    };
    const provider = await context.settings({
        title: 'AI assistant',
        description: 'The model provider, the model and the limits of the assistant',
        settings: settings.map((s) => (s.key === 'model' ? { ...s, validate: toolsCheck } : s)),
    });
    if (typeof context.provide === 'function') context.provide(AI_SERVICE, service);
    else context.services.set(AI_SERVICE, service);

    context.builder.addChoiceProvider?.('ai.models', async () => {
        const connection = configured();
        if (!connection) return manualModels().map((m) => ({ value: m.id, label: m.title ?? m.id }));
        const models = await service.providers.models(connection, manualModels()).catch(() => manualModels());
        return models.map((m) => ({ value: m.id, label: m.title ?? m.id, ...(m.capabilities.tools ? {} : { badge: 'no tools', disabled: true }) }));
    }, { replace: true });

    const missing = provider.missingRequired();
    if (missing.length) return context.needsConfiguration(missing);

    const named = String(connections.forSetting('database')?.name ?? '');
    const databases = named ? context.services.get<QdDatabases>('databases') : undefined;
    if (named && !databases) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before ai, or empty the database setting');
    let store: AiStore;
    if (databases) {
        const runner = databases.database(named);
        if (!runner) throw new Error(`unknown database: ${named}`);
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const sql = new SqlAiStore({ connection: runner.connection, ...history, ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}), history });
        try {
            runner.addSource(sql.migrationSource);
        } catch {
            // already added
        }
        store = sql;
    } else {
        store = new MemoryAiStore();
    }
    await store.ready();
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('ai', () => store.close());
    return {
        prefix: AI_PREFIX,
        router: express.Router(),
        attentionProviders: [
            {
                name: 'ai',
                getAsync: () =>
                    store.kind === 'memory' ? [{ id: 'ai.memory', level: 'warning' as const, title: 'AI conversations are kept in memory and are lost on restart', detail: 'Set the database setting of the ai plugin to keep conversations and usage.' }] : [],
            },
        ],
        store,
        service,
    } as unknown as QdPluginEntryResult;
}
