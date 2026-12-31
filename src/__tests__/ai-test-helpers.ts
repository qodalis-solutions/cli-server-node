/**
 * A harness for the turn tests of the AI assistant: a real `createQdServer` (its tool service, its auth-less caller), a scripted model provider and fake
 * tools: t_read (read), t_change (change, with a preview), t_delete (destructive), t_big (10 MB), t_secret (a registered secret), t_slow (waits for its
 * signal), plugins_settings_set and the shell tools (never run for real), and `extraTools` fillers for the lists past 40 tools.
 */
import { getQdCaller, getQdToolOrigin, registerSecretRedaction, type QdCaller, type QdToolOrigin } from '@qodalis/server-abstractions';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { mcpObjectSchema, type McpTool, type McpToolProvider } from '../mcp';
import { QD_TOOLS_SERVICE, type QdTools } from '../tools/qd-tools';
import { AiProviders } from '../../plugins/ai/providers';
import { MemoryAiStore } from '../../plugins/ai/memory-store';
import { scriptedProvider, type ScriptStep } from '../../plugins/ai/testing/scripted-provider';
import { AiProviderError, type AiChatEvent, type AiConversation, type AiEvent, type AiStoredMessage, type IQdAiProvider } from '../../plugins/ai/model';
import { AiTurnRunner, type AiEventBus, type AiSettings, type AiToolService, type AiTurnDeps } from '../../plugins/ai/turn';
import { AiLease } from '../../plugins/ai/lease';
import { AiCompletion } from '../../plugins/ai/completion';
import type { AiUsageRow } from '../../plugins/ai/model';
import type { AiIdentity } from '../../plugins/ai/identity';
import type { GuideTopic } from '../../plugins/ai/builtin-tools';

/** A value that is registered as a secret: it must never reach a provider, a message or an event. */
export const SECRET_VALUE = 'sk-test-0123456789-secret';

export const DEFAULT_SETTINGS: AiSettings = {
    model: 'test-model',
    models: [],
    instructions: '',
    // The bare server has dozens of tools of its own: the tests see the fakes only
    tools: ['t_*', 'shell_*', 'plugins_settings_set', 'f_*', 'server_info'],
    exclude: [],
    alwaysAsk: [],
    shell: false,
    maxSteps: 25,
    dailyTokensPerUser: 2_000_000,
    monthlyTokens: 0,
};

export interface HarnessOptions {
    script?: ScriptStep[];
    /** A provider of the test's own instead of the scripted one. */
    provider?: IQdAiProvider;
    settings?: Partial<AiSettings>;
    /** Filler tools `f_01`... (read) so that more than 40 tools are visible; `f_30` mentions the lunar phase. */
    extraTools?: number;
    /** More tool providers (their `name` is the provider id of their tools). */
    extraProviders?: McpToolProvider[];
    idleTimeoutMs?: number;
    now?: () => Date;
    guide?: GuideTopic[];
    audit?: AiTurnDeps['audit'];
    retryDelayMs?: AiTurnDeps['retryDelayMs'];
    logger?: AiTurnDeps['logger'];
    /** One store for several runners (two copies of the server). */
    store?: MemoryAiStore;
    /** The tool service the runner gets, made from the real one (a test changes what a person may see or what a schema takes). */
    wrapTools?: (real: QdTools) => AiToolService;
    identity?: AiIdentity;
    /** A lease (an owner id, a retention) for the runner: it owns the conversations it runs. */
    lease?: { ownerId?: string; retentionDays?: number };
    bus?: AiEventBus;
    shell?: AiTurnDeps['shell'];
    shutdownGraceMs?: number;
    /** Gives the runner the model calls of its own (the title, the summary of a long history). */
    completion?: boolean;
    /** The caller the harness acts as (default u1, Ann, every permission). */
    caller?: QdCaller;
}

/** An event bus of one process that several runners share: what a published event is to every copy of a server. */
export class TestBus implements AiEventBus {
    private readonly subscribers: Array<{ pattern: string; handler: (event: { data: Record<string, unknown> }) => unknown }> = [];
    readonly published: Array<{ type: string; data: Record<string, unknown> }> = [];
    async publish(type: string, data: Record<string, unknown> = {}): Promise<void> {
        this.published.push({ type, data });
        for (const s of this.subscribers) if (s.pattern === type || s.pattern === '*') await s.handler({ data });
    }
    subscribe(pattern: string, handler: (event: { data: Record<string, unknown> }) => unknown): () => void {
        const entry = { pattern, handler };
        this.subscribers.push(entry);
        return () => void this.subscribers.splice(this.subscribers.indexOf(entry), 1);
    }
}

/** What the fake tools saw. */
export interface ToolLog {
    calls: Array<{ tool: string; args: Record<string, unknown>; origin?: QdToolOrigin; signal?: AbortSignal; /** Whether the tool ran with an ambient caller (a person). */ hasCaller?: boolean; /** The origin of the call, with or without a caller. */ toolOrigin?: QdToolOrigin }>;
    /** Resolves when t_slow has started. */
    slowStarted: Promise<void>;
}

const text = (value: string) => ({ text: value, isError: false });

/** The class of each fake tool, as the vectors file lists them. */
export function fakeTools(log: ToolLog, startSlow: () => void, writeAudit?: (entry: { timestamp: number; event: string; username: string }) => unknown): McpTool[] {
    const record = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => log.calls.push({ tool, args, origin: getQdCaller()?.origin, signal, hasCaller: getQdCaller() !== undefined, toolOrigin: getQdToolOrigin() });
    const tool = (name: string, description: string, init: Partial<McpTool>, properties: Record<string, object>, required: string[], run: McpTool['call']): McpTool => ({
        name,
        description,
        inputSchema: mcpObjectSchema(properties as never, required),
        requiredPermissions: [],
        ...init,
        call: async (args, ctx) => {
            record(name, args, ctx.signal);
            return run(args, ctx);
        },
    });
    return [
        tool('t_read', 'Reads a thing', { annotations: { readOnlyHint: true } }, { q: { type: 'string' } }, [], async (a) => text(`read:${a.q ?? ''}`)),
        tool(
            't_change',
            'Changes a thing',
            { annotations: {}, preview: async (a) => ({ blocks: [{ type: 'text', value: `Will set ${a.v}` }] }) },
            { v: { type: 'string' }, note: { type: 'string' }, nested: { type: 'object' } },
            ['v'],
            async (a) => text(`changed:${a.v}`),
        ),
        tool('t_fail', 'Reads a thing and fails', { annotations: { readOnlyHint: true } }, { q: { type: 'string' }, nested: { type: 'object' } }, [], async (a) => ({ text: `failed:${a.q ?? ''}`, isError: true })),
        tool('t_flex', 'A call whose class depends on its arguments', { classify: (a) => (a.mode === 'delete' ? 'destructive' : 'change') }, { mode: { type: 'string' } }, ['mode'], async (a) => text(`flex:${a.mode}`)),
        tool('t_wide', 'Returns long text and long blocks', { annotations: { readOnlyHint: true } }, {}, [], async () => ({ text: 'x'.repeat(600_000), blocks: [{ type: 'text', value: 'y'.repeat(600_000) }], isError: false })),
        tool('t_utf8', 'Returns long multi-byte text', { annotations: { readOnlyHint: true } }, {}, [], async () => text('é'.repeat(700_000))),
        tool('t_delete', 'Deletes a thing', { annotations: { destructiveHint: true } }, { id: { type: 'string' } }, ['id'], async (a) => text(`deleted:${a.id}`)),
        tool('t_big', 'Returns a very long text', { annotations: { readOnlyHint: true } }, {}, [], async () => text('b'.repeat(10_000_000))),
        tool('t_secret', 'Returns a secret', { annotations: { readOnlyHint: true } }, {}, [], async () => text(`the key is ${SECRET_VALUE}`)),
        tool('t_slow', 'Waits until it is stopped', { annotations: { readOnlyHint: true } }, {}, [], (_a, ctx) => {
            startSlow();
            return new Promise((resolve) => {
                if (ctx.signal.aborted) return resolve({ text: 'aborted', isError: true });
                ctx.signal.addEventListener('abort', () => resolve({ text: 'aborted', isError: true }), { once: true });
            });
        }),
        tool('t_audited', 'Changes a thing and writes its own audit entry', { annotations: {} }, { v: { type: 'string' } }, ['v'], async (a) => {
            await writeAudit?.({ timestamp: Date.now(), event: 't_audited', username: getQdCaller()?.userName ?? 'anonymous' });
            return text(`audited:${a.v}`);
        }),
        tool('plugins_settings_set', 'Changes the settings of a plugin', { annotations: {} }, { plugin: { type: 'string' }, changes: { type: 'object' } }, ['plugin', 'changes'], async () => text('set')),
        tool('shell_run', 'Runs a command', { annotations: { destructiveHint: true } }, { command: { type: 'string' } }, ['command'], async () => text('ran')),
        tool('shell_read', 'Reads shell output', { annotations: { readOnlyHint: true } }, {}, [], async () => text('output')),
    ];
}

function fillerTools(count: number): McpTool[] {
    return Array.from({ length: count }, (_, i) => {
        const name = `f_${String(i + 1).padStart(2, '0')}`;
        return {
            name,
            description: name === 'f_30' ? 'Reports the lunar phase' : `Filler tool ${i + 1}`,
            inputSchema: mcpObjectSchema({}, []),
            requiredPermissions: [],
            annotations: { readOnlyHint: true },
            call: async () => text(`${name} ran`),
        };
    });
}

/** A provider for the tests that need more than a script: `chat` is the test's generator. */
export function customProvider(chat: IQdAiProvider['chat']): IQdAiProvider & { requests: unknown[] } {
    const requests: unknown[] = [];
    return {
        type: 'test',
        title: 'Custom test provider',
        connectionType: 'ai-test',
        requests,
        models: async () => [],
        chat(request, connection, signal) {
            requests.push(request);
            return chat(request, connection, signal);
        },
    };
}

export async function aiHarness(options: HarnessOptions = {}) {
    const log: ToolLog = { calls: [], slowStarted: undefined as never };
    let startSlow = () => undefined as void;
    log.slowStarted = new Promise<void>((resolve) => (startSlow = resolve));
    registerSecretRedaction(SECRET_VALUE);

    const cli: QdServerResult = createQdServer({
        allowAnonymousAdmin: true,
        configure: (b) => {
            b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
            b.addConnection('main', { type: 'ai-test' });
        },
    });
    const fake: McpToolProvider = { name: 'fake', getTools: () => fakeTools(log, startSlow, (entry) => cli.builder.auditSink?.(entry as never)) };
    cli.builder.addMcpToolProvider(fake);
    if (options.extraTools) cli.builder.addMcpToolProvider({ name: 'filler', getTools: () => fillerTools(options.extraTools!) });
    for (const extra of options.extraProviders ?? []) cli.builder.addMcpToolProvider(extra);
    const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;

    const provider = options.provider ?? scriptedProvider(options.script ?? []);
    const providers = new AiProviders();
    providers.register(provider);
    const store = options.store ?? new MemoryAiStore();
    const lease = options.lease ? new AiLease({ store, now: options.now ?? (() => new Date()), ...(options.lease.ownerId ? { ownerId: options.lease.ownerId } : {}), retentionDays: () => options.lease?.retentionDays ?? 0 }) : undefined;
    const settings: AiSettings = { ...DEFAULT_SETTINGS, ...options.settings };
    const connection = () => cli.builder.connections?.resolve('main') ?? { name: 'main', type: 'ai-test', kind: 'ai', settings: {} };
    const completion = options.completion
        ? new AiCompletion({ store, providers, settings: () => settings, connection, retryDelayMs: options.retryDelayMs ?? (() => 0), ...(options.now ? { now: options.now } : {}) })
        : undefined;
    const runner = new AiTurnRunner({
        store,
        ...(completion ? { completion } : {}),
        tools: options.wrapTools ? options.wrapTools(tools) : tools,
        providers,
        settings: () => settings,
        connection,
        retryDelayMs: options.retryDelayMs ?? (() => 0),
        ...(options.now ? { now: options.now } : {}),
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        ...(options.guide ? { guide: options.guide } : {}),
        ...(options.audit ? { audit: options.audit } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
        ...(options.identity ? { identity: options.identity } : {}),
        ...(lease ? { lease } : {}),
        ...(options.bus ? { bus: options.bus } : {}),
        ...(options.shell ? { shell: options.shell } : {}),
        ...(options.shutdownGraceMs !== undefined ? { shutdownGraceMs: options.shutdownGraceMs } : {}),
    });

    const caller: QdCaller = options.caller ?? { userId: 'u1', userName: 'Ann', permissions: ['*'] };
    let counter = 0;

    return {
        runner,
        lease,
        store,
        provider,
        tools,
        cli,
        caller,
        settings,
        log,
        /** The usage rows written so far. */
        usageRows: (): AiUsageRow[] => [...(store as unknown as { rows: AiUsageRow[] }).rows],
        /** A new idle conversation of the caller (or of `userId`). */
        async conversation(over: Partial<AiConversation> = {}): Promise<AiConversation> {
            const now = new Date().toISOString();
            const c: AiConversation = {
                id: `conv-${++counter}`, userId: caller.userId, userName: caller.userName, title: '', status: 'idle', auth: {}, providerType: 'test', model: 'test-model', grants: [], loadedTools: [],
                lastSeq: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, createdAt: now, updatedAt: now, ...over,
            };
            await store.conversations.create(c);
            return c;
        },
        events: (conversationId: string): Promise<AiEvent[]> => store.events.after(conversationId, 0, 10_000),
        messages: (conversationId: string): Promise<AiStoredMessage[]> => store.messages.all(conversationId),
        /** The pending approval of a call (by the call id), from the stored approvals. */
        async approvalOf(conversationId: string, callId: string) {
            return (await store.approvals.list(conversationId)).find((a) => a.callId === callId);
        },
        async dispose() {
            await runner.dispose();
            lease?.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        },
    };
}

export type Harness = Awaited<ReturnType<typeof aiHarness>>;

/** A script step from the vectors file: an event list, or `{ throw: <provider error code> }`. */
export function stepFromVector(step: AiChatEvent[] | { throw: string }): ScriptStep {
    return Array.isArray(step) ? step : new AiProviderError(step.throw as never, `scripted ${step.throw}`);
}
