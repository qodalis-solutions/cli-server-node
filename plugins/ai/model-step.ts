/** One model call of a turn: the request, the tries, the stream and what is stored of it (spec 4.3 steps 2 and 3). */
import { randomUUID } from 'crypto';
import { AiProviderError, billableTokens, type AiChatEvent, type AiChatRequest, type AiConversation, type AiMessage, type AiPart, type AiStoredMessage, type AiUsage } from './model';
import { BUILTIN_TOOLS } from './builtin-tools';
import { MODEL_RESULT_LIMIT } from './results';
import { SENTENCES } from './sentences';
import { selectTools, toolAreas } from './tool-list';
import { pickGuideTopic } from './builtin-tools';
import { truncateMiddle } from './truncate';
import type { CallOutcome, PendingCall, ResolvedModel, Run, RunnerCtx } from './runner-context';
import { buildInstructions, type AiPageContext, type ServerInfo } from './instructions';
import { fitHistory, estimateTokens, toModelMessages as storedToModel } from './history';
import { UNKNOWN_CAPABILITIES } from './completion';

const MODEL_TRIES = 3;
const MAX_OUTPUT_TOKENS = 16_384;
const RETRYABLE = new Set(['rate_limited', 'overloaded', 'unavailable']);

/** What the person is told when a model call fails for good: a fixed sentence per code, never the provider's own message (it may name a URL). */
function providerFailure(error: unknown): { code: string; message: string } {
    if (error instanceof AiProviderError) {
        if (error.code === 'auth') return { code: 'provider_auth', message: SENTENCES.auth };
        if (error.code === 'context_too_long') return { code: 'context_too_long', message: SENTENCES.contextTooLong };
    }
    return { code: 'provider_unavailable', message: SENTENCES.unavailable };
}


export interface StreamState {
    messageId: string;
    parts: AiPart[];
    usage: AiUsage | undefined;
    ended: { reason: 'stop' | 'tool-calls' | 'length' | 'refused' | 'error'; message?: string; providerData?: unknown } | undefined;
    /** Something of this try reached the person or the history: the call is no longer retried. */
    forwarded: boolean;
}

/** The provider said nothing for `idleTimeoutMs`. */
class TimeoutError extends Error {
    constructor() {
        super('timeout');
        this.name = 'TimeoutError';
    }
}

/** One model call with its tries; stores the assistant message and tells what comes next. */
export async function modelCall(c: RunnerCtx, run: Run, usedBefore: number): Promise<CallOutcome> {
    const model = await c.resolveModel(c.deps.settings()).catch((error) => {
        c.deps.logger?.error(`ai: the model of conversation ${run.conversationId} cannot be used: ${(error as Error)?.message ?? error}`);
        return undefined;
    });
    if (!model) return { kind: 'error', code: 'not_configured', message: SENTENCES.notConfigured };
    const conversation = (await c.deps.store.conversations.get(run.conversationId))!;
    const stored = await c.deps.store.messages.all(run.conversationId);
    let request = await c.buildRequest(run, model, stored, conversation);
    let squeezed = false;
    const state: StreamState = { messageId: randomUUID(), parts: [], usage: undefined, ended: undefined, forwarded: false };
    let failure: unknown;
    try {
        for (let attempt = 1; ; attempt++) {
            try {
                await c.stream(run, model, request, state, usedBefore);
                break;
            } catch (error) {
                // The provider says the request is too long: summarise the oldest turns (once) and ask again
                if (error instanceof AiProviderError && error.code === 'context_too_long' && !squeezed && c.deps.completion && !state.forwarded && !run.controller.signal.aborted && !c.halted(run)) {
                    squeezed = true;
                    const squeeze = { changed: false };
                    const smaller = await c.buildRequest(run, model, stored, conversation, squeeze);
                    if (squeeze.changed) {
                        request = smaller;
                        attempt--;
                        continue;
                    }
                }
                const retry = error instanceof AiProviderError && RETRYABLE.has(error.code) && attempt < MODEL_TRIES && !state.forwarded && !run.controller.signal.aborted && !c.halted(run);
                if (!retry) throw error;
                await c.sleep(run, c.deps.retryDelayMs ? c.deps.retryDelayMs(attempt, error) : (error.retryAfterMs ?? 1000 * 2 ** (attempt - 1)));
            }
        }
    } catch (error) {
        failure = error;
    } finally {
        await c.recordUsage(run, model, state);
    }
    return c.afterCall(run, model, state, failure, stored);
}

/** Stores what the call produced and decides what comes next. */
export async function afterCall(c: RunnerCtx, run: Run, model: ResolvedModel, state: StreamState, failure: unknown, stored: AiStoredMessage[]): Promise<CallOutcome> {
    // A provider call cut off by a shutdown leaves nothing: the next copy makes the call again
    if (c.halted(run) && (failure !== undefined || !state.ended)) return { kind: 'halted' };
    const aborted = run.controller.signal.aborted;
    const calls = state.parts.filter((p): p is Extract<AiPart, { kind: 'tool-call' }> => p.kind === 'tool-call');
    if (failure !== undefined || aborted || !state.ended) {
        // Keep what was shown (never a half-made call), then say how it ended
        const shown = state.parts.filter((p) => p.kind !== 'tool-call');
        if (shown.length > 0) await c.storeAssistant(run, state.messageId, shown, undefined, model);
        if (aborted) return { kind: 'stopped' };
        if (failure === undefined) return { kind: 'error', code: 'provider_unavailable', message: SENTENCES.noEnd };
        if (failure instanceof TimeoutError) return { kind: 'error', code: 'provider_unavailable', message: SENTENCES.timeout };
        return { kind: 'error', ...providerFailure(failure) };
    }
    const end = state.ended;
    if (end.reason === 'error') {
        const shown = state.parts.filter((p) => p.kind !== 'tool-call');
        if (shown.length > 0) await c.storeAssistant(run, state.messageId, shown, undefined, model);
        return { kind: 'error', code: 'provider_unavailable', message: SENTENCES.providerError };
    }
    let parts = state.parts;
    if (end.reason === 'refused' && calls.length === 0 && !parts.some((p) => p.kind === 'text' && p.text.trim())) {
        const text = end.message?.trim() || SENTENCES.refused;
        parts = [...parts, { kind: 'text', text }];
        await c.emit(run.conversationId, 'text', { messageId: state.messageId, delta: text });
    }
    // The model stopped with nothing to say: once per turn it is asked again, then the person is told
    if (end.reason === 'stop' && calls.length === 0 && !parts.some((p) => p.kind === 'text' && p.text.trim())) {
        if (!run.nudged) {
            if (parts.length > 0) await c.storeAssistant(run, state.messageId, parts, end.providerData, model);
            return { kind: 'empty' };
        }
        parts = [...parts, { kind: 'text', text: SENTENCES.noAnswer }];
        await c.emit(run.conversationId, 'text', { messageId: state.messageId, delta: SENTENCES.noAnswer });
    }
    // A second use of an id in one answer gets its own id: the history sent back to the provider must not repeat one
    // ... and so does an id an earlier step of the conversation used (providers that count calls from 0 repeat them)
    const seen = new Set<string>(stored.flatMap((m) => m.parts.filter((p) => p.kind === 'tool-call').map((p) => (p as { callId: string }).callId)));
    const inAnswer = new Set<string>();
    const pending: PendingCall[] = [];
    parts = parts.map((p) => {
        if (p.kind !== 'tool-call') return p;
        let callId = p.callId;
        const duplicate = inAnswer.has(callId);
        inAnswer.add(callId);
        for (let n = 2; seen.has(callId); n++) callId = `${p.callId}~${n}`;
        seen.add(callId);
        pending.push({ callId, name: p.name, args: p.args, duplicate });
        return { ...p, callId };
    });
    if (parts.length > 0) await c.storeAssistant(run, state.messageId, parts, end.providerData, model);
    return pending.length > 0 ? { kind: 'calls', calls: pending } : { kind: 'answer' };
}

export async function storeAssistant(c: RunnerCtx, run: Run, id: string, parts: AiPart[], providerData: unknown, model: ResolvedModel): Promise<void> {
    if (await c.notOurs(run)) return;
    await c.deps.store.messages.append({
        id,
        conversationId: run.conversationId,
        role: 'assistant',
        parts,
        ...(providerData !== undefined ? { providerData: { type: model.provider.type, data: providerData } } : {}),
        createdAt: c.stamp(),
    });
}

/** One try of the call: forwards the text and reasoning as events, collects the parts, the usage and the end. Silence past the idle timeout is a failure. */
export async function stream(c: RunnerCtx, run: Run, model: ResolvedModel, request: AiChatRequest, state: StreamState, usedBefore: number): Promise<void> {
    state.parts = [];
    state.ended = undefined;
    if (run.controller.signal.aborted || c.halted(run)) return;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    run.controller.signal.addEventListener('abort', onAbort, { once: true });
    run.halt.signal.addEventListener('abort', onAbort, { once: true });
    if (c.halted(run)) controller.abort();
    const iterator = model.provider.chat(request, model.connection, controller.signal)[Symbol.asyncIterator]();
    try {
        for (;;) {
            const next = await c.nextWithin(iterator, controller);
            if (next.done || run.controller.signal.aborted || c.halted(run)) return;
            await c.take(run, state, next.value, usedBefore);
            if (state.ended) return;
        }
    } finally {
        run.controller.signal.removeEventListener('abort', onAbort);
        run.halt.signal.removeEventListener('abort', onAbort);
        // A generator that is blocked cannot be closed; abort it and let it go
        controller.abort();
        void Promise.resolve(iterator.return?.()).catch(() => undefined);
    }
}

/** The next event of the provider, or a {@link TimeoutError} when none comes in time. The timer is always cleared. */
export async function nextWithin(c: RunnerCtx, iterator: AsyncIterator<AiChatEvent>, controller: AbortController): Promise<IteratorResult<AiChatEvent>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = iterator.next();
    pending.catch(() => undefined);
    try {
        return await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new TimeoutError());
                }, c.idleTimeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export async function take(c: RunnerCtx, run: Run, state: StreamState, event: AiChatEvent, usedBefore: number): Promise<void> {
    if (run.lost) return;
    switch (event.type) {
        case 'text':
        case 'reasoning': {
            if (!event.delta) return;
            // The first thing a call shows is the moment to be sure the conversation is still this copy's
            if (!state.forwarded && (await c.notOurs(run))) return;
            const last = state.parts[state.parts.length - 1];
            if (last && last.kind === event.type) last.text += event.delta;
            else state.parts.push({ kind: event.type, text: event.delta });
            state.forwarded = true;
            await c.emit(run.conversationId, event.type, { messageId: state.messageId, delta: event.delta });
            return;
        }
        case 'tool-call':
            state.parts.push({ kind: 'tool-call', callId: String(event.callId), name: String(event.name), args: event.args });
            state.forwarded = true;
            return;
        case 'usage': {
            const u = state.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            u.input += event.input ?? 0;
            u.output += event.output ?? 0;
            u.cacheRead += event.cacheRead ?? 0;
            u.cacheWrite += event.cacheWrite ?? 0;
            state.usage = u;
            state.forwarded = true;
            await c.emit(run.conversationId, 'usage', { ...u, usedToday: usedBefore + billableTokens(u), dailyLimit: c.deps.settings().dailyTokensPerUser });
            return;
        }
        case 'end':
            state.ended = { reason: event.reason, message: event.message, providerData: event.providerData };
            return;
        default:
            return;
    }
}

/** One usage row per model call, and the totals of the conversation. */
export async function recordUsage(c: RunnerCtx, run: Run, model: ResolvedModel, state: StreamState): Promise<void> {
    if (!state.usage) return;
    const u = state.usage;
    const prices = model.capabilities?.prices;
    await c.deps.store.usage.add({
        userId: run.userId,
        conversationId: run.conversationId,
        purpose: 'assistant',
        providerType: model.provider.type,
        model: c.deps.settings().model,
        ...u,
        ...(prices ? { cost: (u.input * prices.input + u.output * prices.output + u.cacheRead * (prices.cacheRead ?? prices.input) + u.cacheWrite * (prices.cacheWrite ?? prices.input)) / 1_000_000 } : {}),
        at: c.stamp(),
    });
    const conversation = await c.deps.store.conversations.get(run.conversationId);
    if (conversation) {
        const t = conversation.tokens;
        await c.deps.store.conversations.update(run.conversationId, { tokens: { input: t.input + u.input, output: t.output + u.output, cacheRead: t.cacheRead + u.cacheRead, cacheWrite: t.cacheWrite + u.cacheWrite } }, c.owner());
    }
}

/** A pause that ends early when the turn is stopped; its timer is always cleared. */
export function sleep(c: RunnerCtx, run: Run, ms: number): Promise<void> {
    return new Promise((resolve) => {
        const signals = [run.controller.signal, run.halt.signal];
        const done = () => {
            clearTimeout(timer);
            for (const signal of signals) signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        for (const signal of signals) signal.addEventListener('abort', done, { once: true });
    });
}

/** The system text of a request and what the model is told of the server. */
const NO_SERVER: ServerInfo = { name: 'Qodalis server', version: '', plugins: [] };

/** How a request is squeezed when the provider found it too long: `changed` is set when a summary made it smaller. */
export interface Squeeze {
    changed: boolean;
}

/** The request of a model call: the instructions, the history (summarised when it is too big) and the tools. `squeeze`: the provider said it was too long. */
export async function buildRequest(c: RunnerCtx, run: Run, model: ResolvedModel, stored: AiStoredMessage[], conversation: AiConversation, squeeze?: Squeeze): Promise<AiChatRequest> {
    const settings = c.deps.settings();
    const lastUser = [...stored].reverse().find((m) => m.role === 'user');
    const context = lastUser?.context as AiPageContext | undefined;
    const visible = await c.visibleTools(run);
    const selected = selectTools({ visible, builtin: BUILTIN_TOOLS, ...(context?.page ? { pagePlugin: context.page.plugin } : {}), loaded: conversation.loadedTools });
    run.listed = new Set(selected.map((t) => t.name));
    const make = c.deps.instructions ?? buildInstructions;
    const lastText = lastUser?.parts.map((p) => (p.kind === 'text' ? p.text : '')).join(' ').trim();
    const topic = lastText ? pickGuideTopic(lastText, c.guide) : undefined;
    const tools = selected.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const system = make({
        server: (await Promise.resolve(c.deps.serverInfo?.(c.callerOf(run))).catch(() => undefined)) ?? NO_SERVER,
        person: { name: c.callerOf(run).userName, language: context?.language ?? 'en' },
        ...(toolAreas(visible) ? { toolAreas: toolAreas(visible) } : {}),
        ...(context ? { context } : {}),
        extra: settings.instructions,
        ...(topic ? { guide: { topic: topic.topic, text: topic.text } } : {}),
    });
    const request: AiChatRequest = {
        model: settings.model,
        system,
        messages: c.toModelMessages(stored, model.provider.type),
        tools,
        maxOutputTokens: Math.min(model.capabilities?.maxOutput ?? 4096, MAX_OUTPUT_TOKENS),
    };
    if (c.deps.completion) {
        const fitted = await fitSummary(c, run, model, stored, conversation, estimateTokens(system.length + JSON.stringify(tools).length), squeeze !== undefined);
        if (fitted) {
            request.messages = fitted.messages;
            if (squeeze) squeeze.changed = fitted.summaryUpTo !== conversation.summaryUpTo;
        }
    }
    // The call after an empty answer: the note is only sent, never stored or shown
    if (run.nudging) request.messages = [...request.messages, { role: 'user', parts: [{ kind: 'text', text: SENTENCES.writeAnswer }] }];
    if (settings.effort && model.capabilities?.reasoning) request.effort = settings.effort;
    return request;
}

const SUMMARY_SYSTEM =
    'Summarise the conversation so far for the assistant that will continue it: what the person wants, what was decided, what was done (with the names and ids of things), and what is still open. Be complete and brief. Answer with the summary only.';

/** The history for the call, with the oldest turns summarised (and the summary stored) when it is too big for the model; undefined when that failed. */
async function fitSummary(c: RunnerCtx, run: Run, model: ResolvedModel, stored: AiStoredMessage[], conversation: AiConversation, overheadTokens: number, force: boolean) {
    const completion = c.deps.completion!;
    const summarise = async (text: string): Promise<string> =>
        (await completion.generate({ purpose: 'summary', userId: run.userId, conversationId: run.conversationId, which: 'small', system: SUMMARY_SYSTEM, messages: [{ role: 'user', parts: [{ kind: 'text', text }] }], maxOutputTokens: 1500, signal: run.controller.signal })).text;
    try {
        const fitted = await fitHistory({
            messages: stored,
            ...(conversation.summary !== undefined ? { summary: conversation.summary } : {}),
            ...(conversation.summaryUpTo !== undefined ? { summaryUpTo: conversation.summaryUpTo } : {}),
            contextWindow: (model.capabilities ?? UNKNOWN_CAPABILITIES).contextWindow,
            summarise,
            providerType: model.provider.type,
            overheadTokens,
            force,
        });
        if (fitted.summaryUpTo !== undefined && fitted.summaryUpTo !== conversation.summaryUpTo) {
            await c.deps.store.conversations.update(run.conversationId, { summary: fitted.summary!, summaryUpTo: fitted.summaryUpTo }, c.owner());
        }
        return fitted;
    } catch (error) {
        // No summary (a budget, a provider that fails): the call goes on with the whole history and the provider may refuse it
        c.deps.logger?.debug(`ai: the history of conversation ${run.conversationId} could not be summarised: ${(error as Error)?.message ?? error}`);
        return undefined;
    }
}

/** The stored messages as the provider takes them: reasoning and provider data only go back to the provider that made them; results are cut to 20000 characters. */
export function toModelMessages(_c: RunnerCtx, stored: AiStoredMessage[], providerType: string): AiMessage[] {
    return storedToModel(stored, providerType);
}
