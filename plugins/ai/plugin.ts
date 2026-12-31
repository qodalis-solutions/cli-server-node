/**
 * The entry point of the ai plugin (`qodalis.entry`, `builder.addPlugin`): the core of the AI assistant. It owns the contract of a model provider, the
 * registry the provider plugins (`ai-anthropic`, `ai-openai`, `ai-ollama`) join through the plugin service `ai`, the conversation stores and the
 * settings. With a `database` setting it keeps conversations in that database of the databases plugin; without one, in memory. The users plugin says who
 * the accounts are. The conversation loop and the API come with later parts of the plan.
 */
import express from 'express';
import { addConfigHints, type QdCaller, type QdToolOrigin, type QdConfigSettingDefinition, type QdConfigContext, type QdConfigErrors, type QdConfigValue, type QdPluginContext, type QdPluginEntryInfo, type QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { QdDatabases } from '@qodalis/server-plugin-databases';
import { AI_PREFIX, AI_SERVICE, type AiModelInfo } from './model';
import { MemoryAiStore } from './memory-store';
import { SqlAiStore } from './sql-store';
import { AiService } from './service';
import type { AiStore } from './store';
import { AiCompletion } from './completion';
import { createAiController } from './controller';
import { AI_CLIENT_EVENTS, AI_CONVERSATION_UPDATED, AiEventHub, AiStreams, type AiStreamOptions } from './events';
import { aiConsolePage } from './console-page';
import type { ServerInfo } from './instructions';
import { AiIdentity, type IQdServerAuth } from './identity';
import { AI_EVENTS, AiLease } from './lease';
import { AiTurnRunner, type AiAuditEvent, type AiSettings, type AiToolService } from './turn';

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

/** The permissions of the plugin (catalog group "AI assistant"). */
export const AI_PERMISSION_ENTRIES = [
    { name: 'ai:use', description: 'Talk to the assistant and see its own conversations and usage', group: 'AI assistant' },
    { name: 'ai:admin', description: 'See which model provider the assistant uses, list its models, and change its settings', group: 'AI assistant' },
    { name: 'ai:audit', description: "Read other people's conversations with the assistant and the usage of everyone", group: 'AI assistant' },
];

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
    { key: 'alwaysAsk', label: 'Always ask', description: 'Tools that ask for approval every time, even after a conversation grant (names, a trailing * allowed); by default installing and updating plugins', type: 'string[]', default: ['plugins_install', 'plugins_update'] },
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

/** The manual models a `models` setting value holds (each marked `manual`). */
function manualFrom(raw: QdConfigValue | undefined): AiModelInfo[] {
    return Array.isArray(raw) ? (raw as unknown[]).filter((m): m is AiModelInfo => !!m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string').map((m) => ({ ...m, listed: 'manual' as const })) : [];
}

/** The context of the server's anonymous administrator: whoever reaches a server without an auth provider (all of its conversations belong to it). */
const ANONYMOUS_ADMINISTRATOR = { userId: 'anonymous', userName: 'Anonymous administrator', permissions: ['*'] };

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    if (!context.connections) throw new Error('the ai plugin needs the connections of the server (a server before them cannot run it)');
    const connections = context.connections;
    const service = new AiService();
    const manualModels = (): AiModelInfo[] => manualFrom(provider.value('settings', 'models'));
    const configured = () => connections.forSetting('connection');

    const provider = await context.settings({
        title: 'AI assistant',
        description: 'The model provider, the model and the limits of the assistant',
        // Any change of the settings (and the first read of them) drops the cached model lists, on every copy that applies it
        settings: settings.map((s) => ({ ...s, apply: () => service.providers.invalidate() })),
    });

    /** The model with this id as the provider lists it (cached) or the manual list gives it; undefined when neither knows it or the provider cannot be asked. */
    const knownModel = async (id: string, changes: Record<string, QdConfigValue>): Promise<AiModelInfo | undefined> => {
        const manual = 'models' in changes ? manualFrom(changes.models) : manualModels();
        const named = 'connection' in changes ? changes.connection : provider.value('settings', 'connection');
        const connection = typeof named === 'string' && named && named !== 'none' ? connections.resolve(named, { kind: 'ai' }) : configured();
        if (!connection) return manual.find((m) => m.id === id);
        const list = await service.providers.models(connection, manual).catch(() => manual);
        return list.find((m) => m.id === id);
    };
    // The checks that need the model list ask the provider, so they run after the plain ones, in the async validation of the provider
    const validate = provider.validate.bind(provider);
    (provider as { validate: unknown }).validate = async (sectionId: string, changes: Record<string, QdConfigValue>, ctx?: QdConfigContext) => {
        const errors: QdConfigErrors = { ...validate(sectionId, changes, ctx) };
        if (sectionId !== 'settings') return errors;
        const modelOf = (key: string) => (key in changes ? changes[key] : provider.value('settings', key));
        const model = modelOf('model');
        if (typeof model === 'string' && model.trim() && !errors.model && ('model' in changes || 'connection' in changes || 'models' in changes)) {
            const known = await knownModel(model.trim(), changes);
            if (known && known.capabilities.tools === false) errors.model = `${model.trim()} cannot be the assistant model: it has no tools capability (tools is false)`;
        }
        if ('effort' in changes && !errors.effort && typeof model === 'string' && model.trim()) {
            const known = await knownModel(model.trim(), changes);
            if (known && known.capabilities.reasoning === false) errors.effort = `${model.trim()} has no reasoning capability: it takes no effort level`;
        }
        return errors;
    };
    if (typeof context.provide === 'function') context.provide(AI_SERVICE, service);
    else context.services.set(AI_SERVICE, service);

    context.builder.addChoiceProvider?.('ai.models', async (request) => {
        // The model ids of the provider are for ai:admin (a server without authentication has no caller to refuse)
        if (request.caller && !request.caller.hasPermission('ai:admin')) return [];
        const connection = configured();
        if (!connection) return manualModels().map((m) => ({ value: m.id, label: m.title ?? m.id }));
        const models = await service.providers.models(connection, manualModels()).catch(() => manualModels());
        return models.map((m) => ({ value: m.id, label: m.title ?? m.id, ...(m.capabilities.tools ? {} : { badge: 'no tools', disabled: true }) }));
    }, { replace: true });

    const missing = provider.missingRequired();
    if (missing.length) return context.needsConfiguration(missing);

    // The connection the setting names; unset: the default SQL one when the databases plugin is loaded, else memory (as in the tasks plugin)
    const explicit = String(provider.value('settings', 'database') ?? '').trim();
    const named = String(connections.forSetting('database')?.name ?? explicit);
    const databases = named ? context.services.get<QdDatabases>('databases') : undefined;
    if (named && !databases) {
        if (explicit) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before ai, or empty the database setting');
        context.logger.warn('ai: the databases plugin is not loaded: the conversations stay in memory');
    }
    let store: AiStore;
    // A store given in code (a test, a host with its own) wins over the setting
    const given = context.options.store as AiStore | undefined;
    if (given) {
        store = given;
    } else if (databases) {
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

    // The conversation turns: they run as the identity the conversation stores, one copy of the server owns each, a graceful shutdown leaves them
    // `restarting` and a crash leaves them `running` with a dead lease for another copy to take over
    const text = (key: string): string => String(provider.value('settings', key) ?? '');
    const number = (key: string): number => Number(provider.value('settings', key) ?? 0);
    const list = (key: string): string[] => (Array.isArray(provider.value('settings', key)) ? (provider.value('settings', key) as unknown[]).map(String) : []);
    const aiSettings = (): AiSettings => ({
        model: text('model').trim(),
        smallModel: text('smallModel').trim(),
        ...(['low', 'medium', 'high'].includes(text('effort')) ? { effort: text('effort') as AiSettings['effort'] } : {}),
        models: manualModels(),
        instructions: text('instructions'),
        tools: list('tools'),
        exclude: list('exclude'),
        alwaysAsk: list('alwaysAsk'),
        shell: provider.value('settings', 'shell') === true,
        maxSteps: number('maxSteps') || 25,
        dailyTokensPerUser: number('dailyTokensPerUser'),
        monthlyTokens: number('monthlyTokens'),
    });
    const rawTools = context.services.get<AiToolService>('tools');
    // On a server that protects nothing no person is behind a turn: the tools get no caller (as on the open MCP endpoint), so every check applies its anonymous rule
    const open = <A extends unknown[], R>(fn: (caller: never, ...rest: A) => R) => (caller: QdCaller, ...rest: A): R => fn((AiIdentity.isOpen(caller) ? undefined : caller) as never, ...rest);
    const tools: AiToolService | undefined = rawTools && {
        list: open((c, ...a: []) => rawTools.list(c, ...a)),
        classify: open((c, n: string, a: Record<string, unknown>) => rawTools.classify(c, n, a)),
        validate: open((c, n: string, a: Record<string, unknown>) => rawTools.validate(c, n, a)),
        preview: open((c, n: string, a: Record<string, unknown>, s?: AbortSignal) => rawTools.preview(c, n, a, s)),
        call: open((c, n: string, a: Record<string, unknown>, o?: { signal?: AbortSignal; origin?: QdToolOrigin }) => rawTools.call(c, n, a, o)),
    };
    const auth = context.services.get<{ serverAuth?: IQdServerAuth }>('users')?.serverAuth;
    const now = (context.options.now as (() => Date) | undefined) ?? (() => new Date());
    const logger = context.logger as { error(message: string): void; debug(message: string): void };
    const lease = new AiLease({ store, now, retentionDays: () => number('retentionDays'), logger });
    const identity = new AiIdentity({ ...(auth ? { auth } : {}), anonymous: () => ({ ...ANONYMOUS_ADMINISTRATOR }), now });
    const completion = new AiCompletion({ store, providers: service.providers, settings: aiSettings, connection: () => configured(), now, logger });
    service.bind(completion);
    void completion.refresh();

    const hub = new AiEventHub();
    const streams = new AiStreams(store, hub, (context.options.stream as AiStreamOptions | undefined) ?? {});
    /** Tells the Console's socket (the owner's only) that a conversation of the person changed. */
    const announce = (userId: string, conversationId: string): void => {
        void Promise.resolve(context.eventBus.publish(AI_CONVERSATION_UPDATED, { conversationId }, { userId })).catch(() => undefined);
    };
    /** What changes the list of a person's conversations: a turn starts or ends, an approval is asked, a title is made. */
    const LISTED = new Set(['turn', 'done', 'title', 'approval']);
    const onEvent = (conversationId: string, type: string): void => {
        hub.wake(conversationId);
        if (!LISTED.has(type)) return;
        void store.conversations
            .get(conversationId)
            .then((c) => (c ? announce(c.userId, c.id) : undefined))
            .catch(() => undefined);
    };
    const audit = (entry: AiAuditEvent): void => {
        void Promise.resolve(
            context.audit({
                event: entry.action,
                username: entry.userName,
                actor: entry.userName,
                actorId: entry.userId,
                target: entry.conversationId,
                properties: { tool: entry.tool, argsHash: entry.argsHash, class: entry.class },
            }),
        ).catch(() => undefined);
    };
    /** What the instructions say of the server: from the tool `server_info` (name, version and the features that are on). */
    const serverInfo = async (caller: Parameters<NonNullable<AiToolService['call']>>[0]): Promise<ServerInfo> => {
        const out = await tools!.call(caller, 'server_info', {});
        const info = (out.structured ?? JSON.parse(out.text)) as { name?: unknown; version?: unknown; features?: unknown };
        return {
            name: typeof info.name === 'string' && info.name ? info.name : 'Qodalis server',
            version: typeof info.version === 'string' ? info.version : '',
            plugins: Array.isArray(info.features) ? info.features.map(String) : [],
        };
    };
    const runner = tools
        ? new AiTurnRunner({
              store,
              tools,
              providers: service.providers,
              settings: aiSettings,
              connection: () => configured(),
              now,
              identity,
              lease,
              completion,
              serverInfo,
              onEvent,
              audit,
              bus: context.eventBus,
              shell: context.services.get<{ stopStartedBy(origin: { kind: string; id: string }): Promise<number> }>('shell.runner') as never,
              logger,
          })
        : undefined;
    if (runner) lease.start();
    // An account that is deleted takes its conversations with it (its usage rows stay, with the user id)
    const unsubscribe = context.eventBus.subscribe('user:deleted', (event) => {
        const userId = (event as { data?: { userId?: unknown } }).data?.userId;
        if (typeof userId === 'string' && userId) void store.conversations.deleteForUser(userId).catch((error) => logger.error(`ai: deleting the conversations of ${userId} failed: ${(error as Error)?.message ?? error}`));
    });
    (context.restart as { onShutdown?(name: string, fn: () => unknown, timeoutMs?: number): void }).onShutdown?.('ai', async () => {
        // The streams end, the turns stop their provider calls, give the tool calls the grace and leave `restarting`; then nothing of the plugin runs
        streams.closeAll();
        unsubscribe();
        await lease.shutdown();
        await runner?.dispose();
        await store.close();
    }, 20_000);
    const router = createAiController({
        store,
        ...(runner ? { runner } : {}),
        completion,
        providers: service.providers,
        settings: aiSettings,
        connection: () => configured(),
        identity,
        streams,
        anonymous: () => ({ ...ANONYMOUS_ADMINISTRATOR }),
        audit: (entry) =>
            void Promise.resolve(context.audit({ event: entry.event, username: entry.userName, actor: entry.userName, actorId: entry.userId, target: entry.conversationId })).catch(() => undefined),
        announce,
        now,
        logger,
    });
    const consolePage = aiConsolePage(context.options.consoleDir as string | false | undefined);
    return {
        prefix: AI_PREFIX,
        router,
        permissions: AI_PERMISSION_ENTRIES,
        routePermissions: [{ path: AI_PREFIX, read: 'ai:use', write: 'ai:use' }],
        consolePages: consolePage ? [consolePage] : [],
        attentionProviders: [
            {
                name: 'ai',
                getAsync: () =>
                    store.kind === 'memory' ? [{ id: 'ai.memory', level: 'warning' as const, title: 'AI conversations are kept in memory and are lost on restart', detail: 'Set the database setting of the ai plugin to keep conversations and usage.' }] : [],
            },
        ],
        events: [...AI_EVENTS, ...AI_CLIENT_EVENTS],
        store,
        service,
        runner,
        lease,
    } as unknown as QdPluginEntryResult;
}
