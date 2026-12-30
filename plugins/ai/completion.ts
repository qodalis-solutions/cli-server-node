/**
 * One model call without tools (spec 4.4 and 4.7): what other plugins get from `AiService.complete`, and what the turn uses for the title of a
 * conversation and the summary of a long history. It counts against the budget of the person, writes a usage row with the purpose of the caller, and
 * answers in a JSON schema when asked (with one repair call for a model that cannot do it by itself).
 */
import type { QdCaller, QdResolvedConnection } from '@qodalis/server-abstractions';
import { budgetProblem, usedTodayBy } from './budget';
import { schemaProblem } from './json-schema';
import {
    AiCapabilityError,
    AiProviderError,
    type AiCapabilities,
    type AiChatRequest,
    type AiMessage,
    type AiModelInfo,
    type AiUsage,
    type IQdAiProvider,
} from './model';
import type { AiProviders } from './providers';
import { SENTENCES } from './sentences';
import type { AiStore } from './store';
import type { AiSettings } from './turn';
import { AiError } from './errors';

/** Which of the two configured models a call uses. */
export type AiModelChoice = 'assistant' | 'small';

/** What a plugin asks of `AiService.complete`. */
export interface AiCompleteRequest {
    /** Why: the usage row says it (`tasks.summary`). */
    purpose: string;
    system?: string;
    prompt: string | AiMessage[];
    /** A JSON schema the answer must fit. */
    schema?: object;
    /** Default `small`. */
    model?: AiModelChoice;
    maxOutputTokens?: number;
}

export interface AiCompleteResult {
    text: string;
    /** The parsed answer when a schema was given. */
    structured?: unknown;
    usage: AiUsage;
}

/** What is assumed of a model the provider does not list and the settings do not describe. */
export const UNKNOWN_CAPABILITIES: AiCapabilities = {
    tools: true, parallelTools: false, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 128_000, maxOutput: 4096,
};

const TRIES = 3;
const RETRYABLE = new Set(['rate_limited', 'overloaded', 'unavailable']);
const DEFAULT_MAX_OUTPUT = 2048;

export interface AiCompletionDeps {
    store: AiStore;
    providers: AiProviders;
    settings: () => AiSettings;
    connection: () => QdResolvedConnection | undefined;
    now?: () => Date;
    /** The wait before try `attempt + 1` (default: what the provider says, else 1 s, 2 s...). */
    retryDelayMs?: (attempt: number, error: AiProviderError) => number;
    logger?: { error(message: string): void; debug(message: string): void };
}

/** The model a call goes to. */
export interface ModelTarget {
    provider: IQdAiProvider;
    connection: QdResolvedConnection;
    id: string;
    capabilities: AiCapabilities | undefined;
}

export interface GenerateInput {
    purpose: string;
    userId: string;
    conversationId?: string;
    which: AiModelChoice;
    system?: string;
    messages: AiMessage[];
    maxOutputTokens?: number;
    responseSchema?: object;
    signal?: AbortSignal;
}

export class AiCompletion {
    private readonly now: () => Date;

    constructor(private readonly deps: AiCompletionDeps) {
        this.now = deps.now ?? (() => new Date());
    }

    private modelId(which: AiModelChoice): string {
        const settings = this.deps.settings();
        const small = settings.smallModel?.trim();
        return which === 'small' && small ? small : settings.model.trim();
    }

    /** Asks the provider for its models (kept 10 minutes), so that `capabilities` can answer; a provider that cannot be asked leaves the manual models. */
    async refresh(): Promise<void> {
        const connection = this.deps.connection();
        if (connection && this.deps.providers.forConnection(connection)) await this.deps.providers.models(connection, this.deps.settings().models).catch(() => undefined);
    }

    /** The capabilities of a configured model as far as they are known without asking; undefined: the assistant is not configured. */
    capabilities(which: AiModelChoice = 'assistant'): AiCapabilities | undefined {
        const connection = this.deps.connection();
        const id = this.modelId(which);
        if (!connection || !id || !this.deps.providers.forConnection(connection)) return undefined;
        const manual = this.deps.settings().models;
        return manual.find((m) => m.id === id)?.capabilities ?? this.deps.providers.cachedModels(connection.name)?.find((m) => m.id === id)?.capabilities ?? UNKNOWN_CAPABILITIES;
    }

    /** The provider, the connection and the model of a choice; not configured: 503 `not_configured`. */
    async target(which: AiModelChoice): Promise<ModelTarget> {
        const connection = this.deps.connection();
        const provider = connection ? this.deps.providers.forConnection(connection) : undefined;
        const id = this.modelId(which);
        if (!connection || !provider || !id) throw new AiError('not_configured', SENTENCES.notConfigured, 503);
        const models: AiModelInfo[] = await this.deps.providers.models(connection, this.deps.settings().models).catch((error) => {
            this.deps.logger?.debug(`ai: the models of the connection could not be listed: ${(error as Error)?.message ?? error}`);
            return this.deps.settings().models;
        });
        return { provider, connection, id, capabilities: models.find((m) => m.id === id)?.capabilities };
    }

    /** One call: the text and the usage; the usage row is written (also for a call that fails after it used tokens). */
    async generate(input: GenerateInput): Promise<AiCompleteResult> {
        const target = await this.target(input.which);
        const request: AiChatRequest = {
            model: target.id,
            system: input.system ?? '',
            messages: input.messages,
            tools: [],
            maxOutputTokens: Math.min(input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT, target.capabilities?.maxOutput ?? input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT),
            ...(input.responseSchema ? { responseSchema: input.responseSchema } : {}),
        };
        const usage: AiUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        let text = '';
        try {
            for (let attempt = 1; ; attempt++) {
                text = '';
                const before = { ...usage };
                try {
                    for await (const event of target.provider.chat(request, target.connection, input.signal ?? new AbortController().signal)) {
                        if (event.type === 'text') text += event.delta;
                        else if (event.type === 'usage') {
                            usage.input += event.input;
                            usage.output += event.output;
                            usage.cacheRead += event.cacheRead ?? 0;
                            usage.cacheWrite += event.cacheWrite ?? 0;
                        } else if (event.type === 'end' && event.reason === 'error') throw new AiProviderError('unavailable', event.message ?? SENTENCES.providerError);
                    }
                    break;
                } catch (error) {
                    Object.assign(usage, before);
                    const retry = error instanceof AiProviderError && RETRYABLE.has(error.code) && attempt < TRIES && !input.signal?.aborted;
                    if (!retry) throw error;
                    await new Promise((resolve) => setTimeout(resolve, this.deps.retryDelayMs ? this.deps.retryDelayMs(attempt, error) : (error.retryAfterMs ?? 1000 * 2 ** (attempt - 1))));
                }
            }
        } catch (error) {
            throw this.failure(error);
        } finally {
            await this.record(input, target, usage);
        }
        return { text, usage };
    }

    private failure(error: unknown): Error {
        if (error instanceof AiError) return error;
        if (error instanceof AiProviderError) {
            if (error.code === 'auth') return new AiError('provider_auth', SENTENCES.auth, 502);
            if (error.code === 'context_too_long') return new AiError('context_too_long', SENTENCES.contextTooLong, 400);
        }
        this.deps.logger?.debug(`ai: a model call failed: ${(error as Error)?.message ?? error}`);
        return new AiError('provider_unavailable', SENTENCES.unavailable, 503);
    }

    private async record(input: GenerateInput, target: ModelTarget, usage: AiUsage): Promise<void> {
        if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0) return;
        const prices = target.capabilities?.prices;
        await this.deps.store.usage.add({
            userId: input.userId,
            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
            purpose: input.purpose,
            providerType: target.provider.type,
            model: target.id,
            ...usage,
            ...(prices ? { cost: (usage.input * prices.input + usage.output * prices.output + usage.cacheRead * (prices.cacheRead ?? prices.input) + usage.cacheWrite * (prices.cacheWrite ?? prices.input)) / 1_000_000 } : {}),
            at: this.now().toISOString(),
        });
    }

    /** The call of another plugin: one model call, checked against what the model can do and the budget of the caller, with the repair of a schema answer. */
    async complete(request: AiCompleteRequest, caller: QdCaller, signal?: AbortSignal): Promise<AiCompleteResult> {
        const which = request.model ?? 'small';
        const target = await this.target(which);
        const messages: AiMessage[] = typeof request.prompt === 'string' ? [{ role: 'user', parts: [{ kind: 'text', text: request.prompt }] }] : request.prompt;
        const parts = messages.flatMap((m) => (m.role === 'tool' ? [] : m.parts));
        const caps = target.capabilities;
        if (caps && parts.some((p) => p.kind === 'image') && !caps.images) throw new AiCapabilityError('images', `the model ${target.id} has no images capability: the request carries an image`);
        if (caps && parts.some((p) => p.kind === 'file') && !caps.files) throw new AiCapabilityError('files', `the model ${target.id} has no files capability: the request carries a file`);
        const blocked = await budgetProblem({ store: this.deps.store, settings: this.deps.settings, now: this.now }, caller.userId);
        if (blocked) throw new AiError(blocked.code, blocked.message, 429);
        const base = { purpose: request.purpose, userId: caller.userId, which, ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}), ...(signal ? { signal } : {}) };
        const system = request.system ?? '';
        if (!request.schema) {
            const out = await this.generate({ ...base, ...(system ? { system } : {}), messages });
            return out;
        }
        const native = caps?.structuredOutput === true;
        const asked = native ? system : `${system ? `${system}\n\n` : ''}Answer only with one JSON value that fits this JSON Schema, with no other text:\n${JSON.stringify(request.schema)}`;
        const first = await this.generate({ ...base, ...(asked ? { system: asked } : {}), messages, ...(native ? { responseSchema: request.schema } : {}) });
        const parsed = this.parse(first.text, request.schema);
        if (parsed.ok) return { ...first, structured: parsed.value };
        if (native) throw new AiError('invalid_output', `The model's answer does not fit the schema: ${parsed.reason}`, 502);
        // One repair call: the model sees its answer and what is wrong with it
        const repair: AiMessage[] = [
            ...messages,
            { role: 'assistant', parts: [{ kind: 'text', text: first.text }] },
            { role: 'user', parts: [{ kind: 'text', text: `That answer is not valid (${parsed.reason}). Answer again with only the JSON value that fits the schema.` }] },
        ];
        const second = await this.generate({ ...base, ...(asked ? { system: asked } : {}), messages: repair });
        const usage = { input: first.usage.input + second.usage.input, output: first.usage.output + second.usage.output, cacheRead: first.usage.cacheRead + second.usage.cacheRead, cacheWrite: first.usage.cacheWrite + second.usage.cacheWrite };
        const again = this.parse(second.text, request.schema);
        if (!again.ok) throw new AiError('invalid_output', `The model's answer does not fit the schema: ${again.reason}`, 502);
        return { text: second.text, structured: again.value, usage };
    }

    private parse(text: string, schema: object): { ok: true; value: unknown } | { ok: false; reason: string } {
        const body = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        let value: unknown;
        try {
            value = JSON.parse(body);
        } catch {
            return { ok: false, reason: 'it is not JSON' };
        }
        const problem = schemaProblem(schema, value);
        return problem ? { ok: false, reason: problem } : { ok: true, value };
    }

    /** What the person used today: the budget line of the status. */
    usedToday(userId: string): Promise<number> {
        return usedTodayBy(this.deps.store, this.now(), userId);
    }
}
