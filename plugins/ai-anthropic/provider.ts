/**
 * The Anthropic provider of the ai plugin: it only translates between `IQdAiProvider` and the Messages API (`POST /v1/messages`, streaming, API version
 * 2026-10-21) over plain `fetch`. It keeps no state, stores nothing and never runs a tool. The translation is two pure functions: `toAnthropicBody` (the
 * request to the JSON body) and `fromAnthropicStream` (the server-sent lines to events), both driven by the shared vectors (`providers.anthropic`).
 * The API key is never put in an error, a log line or an event.
 */
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import {
    AiCapabilityError,
    AiProviderError,
    type AiChatEvent,
    type AiChatRequest,
    type AiMessage,
    type AiModelInfo,
    type AiPart,
    type AiProviderErrorCode,
    type IQdAiProvider,
} from '@qodalis/server-plugin-ai';
import { anthropicCapabilities, modelFromApi, type ApiModel } from './models';

/** The `anthropic-version` header: the current version of the API (the one that removed `temperature`, `top_p` and `top_k`, which this provider never sends). */
export const ANTHROPIC_API_VERSION = '2026-10-21';
export const ANTHROPIC_DEFAULT_BASE_URL = 'https://api.anthropic.com';
/** The most `cache_control` marks a request may carry. */
const MAX_CACHE_MARKS = 4;
const MODELS_PAGE_SIZE = 1000;
const MODELS_MAX_PAGES = 10;
const MODELS_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_CHARS = 500;

type Block = Record<string, unknown>;
interface WireMessage {
    role: 'user' | 'assistant';
    content: Block[];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The ids of tool calls on the wire. The API takes `[a-zA-Z0-9_-]` in a tool_use id; the core may have renamed a repeated id to `<id>~n`, so every other
 * character becomes `_` and a different id that lands on an id already used gets `_2`, `_3`, ... The same map serves a request's `tool_use` and `tool_result`.
 */
class CallIds {
    private readonly byOriginal = new Map<string, string>();
    private readonly used = new Set<string>();

    map(original: string): string {
        const known = this.byOriginal.get(original);
        if (known !== undefined) return known;
        const base = original.replace(/[^a-zA-Z0-9_-]/g, '_') || '_';
        let id = base;
        for (let n = 2; this.used.has(id); n++) id = `${base}_${n}`;
        this.used.add(id);
        this.byOriginal.set(original, id);
        return id;
    }
}

const TEXT_FILE = /^(?:text\/.+|application\/(?:json|xml|x-yaml|yaml|csv))$/i;

function userBlocks(parts: AiPart[]): Block[] {
    const blocks: Block[] = [];
    for (const part of parts) {
        if (part.kind === 'text') {
            if (part.text.trim()) blocks.push({ type: 'text', text: part.text });
        } else if (part.kind === 'image') {
            blocks.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
        } else if (part.kind === 'file') {
            if (part.mediaType === 'application/pdf') {
                blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: part.data }, title: part.name });
            } else if (TEXT_FILE.test(part.mediaType)) {
                blocks.push({ type: 'document', source: { type: 'text', media_type: 'text/plain', data: Buffer.from(part.data, 'base64').toString('utf8') }, title: part.name });
            } else {
                throw new AiCapabilityError('files', `the file ${part.name} (${part.mediaType}) cannot be sent to Anthropic: only PDF and text files can`);
            }
        }
    }
    return blocks;
}

/** The thinking and redacted thinking blocks of an Anthropic answer, from the `providerData` the core stored with it (none for another provider's). */
function thinkingBlocks(message: Extract<AiMessage, { role: 'assistant' }>): Block[] {
    const stored = message.providerData;
    if (stored?.type !== 'anthropic') return [];
    const list = (stored.data as { thinking?: unknown } | null | undefined)?.thinking;
    if (!Array.isArray(list)) return [];
    const blocks: Block[] = [];
    for (const item of list as Array<Record<string, unknown>>) {
        if (item?.type === 'thinking' && typeof item.thinking === 'string' && typeof item.signature === 'string') {
            blocks.push({ type: 'thinking', thinking: item.thinking, signature: item.signature });
        } else if (item?.type === 'redacted_thinking' && typeof item.data === 'string') {
            blocks.push({ type: 'redacted_thinking', data: item.data });
        }
    }
    return blocks;
}

const isThinkingBlock = (block: Block): boolean => block.type === 'thinking' || block.type === 'redacted_thinking';

function assistantBlocks(message: Extract<AiMessage, { role: 'assistant' }>, ids: CallIds, dropThinking: boolean): Block[] {
    const blocks: Block[] = [];
    for (const part of message.parts) {
        if (part.kind === 'text') {
            if (part.text.trim()) blocks.push({ type: 'text', text: part.text });
        } else if (part.kind === 'tool-call') {
            blocks.push({ type: 'tool_use', id: ids.map(part.callId), name: part.name, input: part.args ?? {} });
        }
        // `reasoning` is for display: what the model needs back is the signed blocks of providerData
    }
    if (dropThinking) return blocks;
    // An answer with only thinking (cut off by max_tokens, say) stays: leaving out part of a run of signed blocks is a 400. A request may not end on it:
    // `toAnthropicBody` removes it when it is the last message.
    return [...thinkingBlocks(message), ...blocks];
}

/** What `toAnthropicBody` can be asked for besides the request. */
export interface AnthropicBodyOptions {
    /** Leave every `thinking` and `redacted_thinking` block out of the history (the recovery from a rejected thinking history). */
    dropThinking?: boolean;
}

/** The body of `POST /v1/messages` for a request. Pure: the same request always gives the same body. */
export function toAnthropicBody(request: AiChatRequest, options: AnthropicBodyOptions = {}): Record<string, unknown> {
    const ids = new CallIds();
    const messages: WireMessage[] = [];
    /** Per message of the request: the block its content ended with, as [message, block] of the wire messages. */
    const lastBlock: Array<[number, number] | undefined> = [];
    let toolGroup: WireMessage | undefined;
    request.messages.forEach((message, index) => {
        if (message.role === 'tool') {
            // Every result of one assistant turn goes in one user message, ahead of any text
            const block: Block = {
                type: 'tool_result',
                tool_use_id: ids.map(message.callId),
                ...(message.text ? { content: message.text } : {}),
                ...(message.isError ? { is_error: true } : {}),
            };
            if (!toolGroup || messages[messages.length - 1] !== toolGroup) {
                toolGroup = { role: 'user', content: [] };
                messages.push(toolGroup);
            }
            toolGroup.content.push(block);
            lastBlock[index] = [messages.length - 1, toolGroup.content.length - 1];
            return;
        }
        const content = message.role === 'user' ? userBlocks(message.parts) : assistantBlocks(message, ids, options.dropThinking === true);
        if (content.length === 0) return;
        messages.push({ role: message.role, content });
        // cache_control never goes on a thinking block (400): a message of thinking alone takes no mark
        if (!isThinkingBlock(content[content.length - 1])) lastBlock[index] = [messages.length - 1, content.length - 1];
    });
    // A request must not end on a thinking block (400)
    const final = messages[messages.length - 1];
    if (final?.role === 'assistant' && final.content.every(isThinkingBlock)) messages.pop();

    // cacheBreakpoints are indexes of request messages; the API takes at most four marks, the last ones win
    const marks = new Map<string, [number, number]>();
    for (const index of request.cacheBreakpoints ?? []) {
        const at = Number.isInteger(index) ? lastBlock[index] : undefined;
        if (at) marks.set(`${at[0]}:${at[1]}`, at);
    }
    [...marks.values()]
        .sort((a, b) => a[0] - b[0] || a[1] - b[1])
        .slice(-MAX_CACHE_MARKS)
        .forEach(([m, b]) => {
            messages[m].content[b] = { ...messages[m].content[b], cache_control: { type: 'ephemeral' } };
        });

    const body: Record<string, unknown> = { model: request.model, max_tokens: request.maxOutputTokens, stream: true };
    if (request.system) body.system = request.system;
    if (request.effort && request.effort !== 'off') body.thinking = { type: 'adaptive', display: 'summarized' };
    const output: Record<string, unknown> = {};
    if (request.effort && request.effort !== 'off') output.effort = request.effort;
    if (request.responseSchema) output.format = { type: 'json_schema', schema: request.responseSchema };
    if (Object.keys(output).length > 0) body.output_config = output;
    if (request.tools.length > 0) body.tools = request.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
    body.messages = messages;
    return body;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------------------------------------

/** Takes the key out of a text: the connection's own key and anything shaped like an Anthropic key. */
export function scrubKey(text: string, key?: string): string {
    let out = key ? text.split(key).join('[key]') : text;
    out = out.replace(/sk-ant-[A-Za-z0-9_-]+/g, '[key]');
    return out.length > MAX_MESSAGE_CHARS ? `${out.slice(0, MAX_MESSAGE_CHARS)}...` : out;
}

/** The wording the API is known to use when the input does not fit the context window (the documentation names no message for it). */
const TOO_LONG = /prompt is too long|input is too long|exceeds? the (?:maximum )?context|context (?:window|length|limit)|too many (?:input )?tokens|maximum context/i;

function byErrorType(type: string | undefined, message: string): AiProviderErrorCode | undefined {
    switch (type) {
        case 'authentication_error':
        case 'permission_error':
        case 'billing_error':
            return 'auth';
        case 'rate_limit_error':
            return 'rate_limited';
        case 'overloaded_error':
            return 'overloaded';
        case 'request_too_large':
            return 'context_too_long';
        case 'invalid_request_error':
            return TOO_LONG.test(message) ? 'context_too_long' : 'bad_request';
        case 'not_found_error':
            return 'bad_request';
        case 'api_error':
        case 'timeout_error':
            return 'unavailable';
        default:
            return undefined;
    }
}

function retryAfterMs(value: string | null | undefined): number | undefined {
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const at = Date.parse(value);
    return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/**
 * The message of the 400 for a thinking block that fails the preserved-thinking prefix check. The documentation (build-with-claude/preserved-thinking/
 * fix-bound-to-a-different-conversation, "Handle the error in code") says to match this sentence only: the rest of the message can change.
 */
const BOUND_TO_OTHER_CONVERSATION = /The block is bound to a different conversation/;

/** The `error.message` of an error body (empty when the body is not the API's JSON). */
function errorMessageOf(text: string): string {
    try {
        const message = (JSON.parse(text) as { error?: { message?: unknown } })?.error?.message;
        return typeof message === 'string' ? message : '';
    } catch {
        return '';
    }
}

/** An error of the stream (`event: error`): the HTTP status is already 200, the kind is in the error's type. */
function streamError(error: { type?: unknown; message?: unknown } | undefined): AiProviderError {
    const type = typeof error?.type === 'string' ? error.type : undefined;
    const message = typeof error?.message === 'string' ? error.message : '';
    return new AiProviderError(byErrorType(type, message) ?? 'unavailable', scrubKey(`Anthropic API error${type ? ` ${type}` : ''}${message ? `: ${message}` : ''}`));
}

/** An error answer of the API: the status decides, the body's type and message say what. */
function httpError(status: number, headers: Headers, text: string, key: string): AiProviderError {
    let type: string | undefined;
    let message = '';
    let errorCode: string | undefined;
    try {
        const parsed = JSON.parse(text) as { error?: { type?: unknown; message?: unknown; details?: { error_code?: unknown } } };
        if (typeof parsed?.error?.type === 'string') type = parsed.error.type;
        if (typeof parsed?.error?.message === 'string') message = parsed.error.message;
        if (typeof parsed?.error?.details?.error_code === 'string') errorCode = parsed.error.details.error_code;
    } catch {
        // not JSON (a gateway's page): the status alone says it
    }
    let code: AiProviderErrorCode;
    if (status === 401 || status === 402 || status === 403) code = 'auth';
    else if (status === 413) code = 'context_too_long';
    else if (status === 429) code = errorCode === 'enforced_spend_limit_reached' ? 'bad_request' : 'rate_limited';
    else if (status === 529) code = 'overloaded';
    else if (status === 400) code = TOO_LONG.test(message) ? 'context_too_long' : 'bad_request';
    else if (status === 408 || status === 409 || status >= 500) code = 'unavailable';
    else code = byErrorType(type, message) ?? 'bad_request';
    const retry = code === 'rate_limited' || code === 'overloaded' || code === 'unavailable' ? retryAfterMs(headers.get('retry-after')) : undefined;
    const text2 = `Anthropic API error ${status}${type ? ` ${type}` : ''}${message ? `: ${message}` : ''}`;
    return new AiProviderError(code, scrubKey(text2, key), retry);
}

/** What a failed `fetch` becomes: the origin and the system's error code, never the key (nor the request). */
function networkError(error: unknown, url: string, key: string): AiProviderError {
    let origin = 'the API';
    try {
        origin = new URL(url).origin;
    } catch {
        // keep the generic name
    }
    const code = (error as { cause?: { code?: unknown } })?.cause?.code ?? (error as { code?: unknown })?.code;
    return new AiProviderError('unavailable', scrubKey(`could not reach the Anthropic API at ${origin}${typeof code === 'string' ? ` (${code})` : ''}`, key));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Stream
// ---------------------------------------------------------------------------------------------------------------------------------------------------

type Active =
    | { kind: 'thinking'; thinking: string; signature: string }
    | { kind: 'redacted'; data: string }
    | { kind: 'tool'; id: string; name: string; json: string }
    | { kind: 'other' };

function endReason(stop: unknown): 'stop' | 'tool-calls' | 'length' | 'refused' {
    switch (stop) {
        case 'tool_use':
            return 'tool-calls';
        case 'max_tokens':
        case 'model_context_window_exceeded':
            return 'length';
        case 'refusal':
            return 'refused';
        default:
            return 'stop';
    }
}

/**
 * The events of one answer from the server-sent lines of its stream (`event:`/`data:` lines and blanks, as received). A tool call is yielded whole when its
 * block closes. Thinking blocks are kept in the order received and handed back in `end.providerData` as `{ thinking: [...] }`. Throws an `AiProviderError`
 * for an `error` event and for a stream that ends before `message_stop`.
 */
export async function* fromAnthropicStream(lines: AsyncIterable<string>): AsyncGenerator<AiChatEvent> {
    const active = new Map<number, Active>();
    const thinking: Array<Record<string, string>> = [];
    const usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } = {};
    let stop: unknown;
    let explanation: string | undefined;
    let failure: string | undefined;
    let finished = false;

    const absorb = (u: Record<string, unknown> | undefined): void => {
        if (!u) return;
        if (typeof u.input_tokens === 'number') usage.input = u.input_tokens;
        if (typeof u.output_tokens === 'number') usage.output = u.output_tokens;
        if (typeof u.cache_read_input_tokens === 'number') usage.cacheRead = u.cache_read_input_tokens;
        if (typeof u.cache_creation_input_tokens === 'number') usage.cacheWrite = u.cache_creation_input_tokens;
    };

    for await (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (!line.startsWith('data:')) continue;
        let event: any;
        try {
            event = JSON.parse(line.slice(5).replace(/^ /, ''));
        } catch {
            continue;
        }
        switch (event?.type) {
            case 'message_start':
                absorb(event.message?.usage);
                break;
            case 'content_block_start': {
                const block = event.content_block ?? {};
                if (block.type === 'text') {
                    if (typeof block.text === 'string' && block.text) yield { type: 'text', delta: block.text };
                } else if (block.type === 'thinking') {
                    const text = typeof block.thinking === 'string' ? block.thinking : '';
                    active.set(event.index, { kind: 'thinking', thinking: text, signature: typeof block.signature === 'string' ? block.signature : '' });
                    if (text) yield { type: 'reasoning', delta: text };
                } else if (block.type === 'redacted_thinking') {
                    active.set(event.index, { kind: 'redacted', data: typeof block.data === 'string' ? block.data : '' });
                } else if (block.type === 'tool_use') {
                    active.set(event.index, { kind: 'tool', id: String(block.id ?? ''), name: String(block.name ?? ''), json: '' });
                } else {
                    active.set(event.index, { kind: 'other' });
                }
                break;
            }
            case 'content_block_delta': {
                const delta = event.delta ?? {};
                const block = active.get(event.index);
                if (delta.type === 'text_delta') {
                    if (typeof delta.text === 'string' && delta.text) yield { type: 'text', delta: delta.text };
                } else if (delta.type === 'thinking_delta' && block?.kind === 'thinking') {
                    if (typeof delta.thinking === 'string' && delta.thinking) {
                        block.thinking += delta.thinking;
                        yield { type: 'reasoning', delta: delta.thinking };
                    }
                } else if (delta.type === 'signature_delta' && block?.kind === 'thinking') {
                    if (typeof delta.signature === 'string') block.signature = delta.signature;
                } else if (delta.type === 'input_json_delta' && block?.kind === 'tool') {
                    if (typeof delta.partial_json === 'string') block.json += delta.partial_json;
                }
                break;
            }
            case 'content_block_stop': {
                const block = active.get(event.index);
                active.delete(event.index);
                if (block?.kind === 'thinking') {
                    thinking.push({ type: 'thinking', thinking: block.thinking, signature: block.signature });
                } else if (block?.kind === 'redacted') {
                    thinking.push({ type: 'redacted_thinking', data: block.data });
                } else if (block?.kind === 'tool') {
                    let args: unknown;
                    try {
                        args = block.json.trim() === '' ? {} : JSON.parse(block.json);
                    } catch {
                        args = undefined;
                    }
                    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
                        failure ??= `the model sent tool arguments that are not valid JSON (${block.name})`;
                    } else {
                        yield { type: 'tool-call', callId: block.id, name: block.name, args: args as Record<string, unknown> };
                    }
                }
                break;
            }
            case 'message_delta':
                if (event.delta?.stop_reason !== undefined && event.delta.stop_reason !== null) stop = event.delta.stop_reason;
                if (typeof event.delta?.stop_details?.explanation === 'string') explanation = event.delta.stop_details.explanation;
                absorb(event.usage);
                break;
            case 'message_stop':
                finished = true;
                break;
            case 'error':
                throw streamError(event.error);
            default:
                // ping and the events of a newer API are ignored
                break;
        }
        if (finished) break;
    }
    if (!finished) throw new AiProviderError('unavailable', 'the Anthropic stream ended before the answer was complete');

    if (usage.input !== undefined || usage.output !== undefined) {
        yield {
            type: 'usage',
            input: usage.input ?? 0,
            output: usage.output ?? 0,
            ...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
            ...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
        };
    }
    if (failure) {
        yield { type: 'end', reason: 'error', message: failure };
        return;
    }
    const reason = endReason(stop);
    yield {
        type: 'end',
        reason,
        ...(reason === 'refused' && explanation ? { message: explanation } : {}),
        ...(thinking.length > 0 ? { providerData: { thinking } } : {}),
    };
}

/** The lines of a response body, as received: split on line feeds (a carriage return before one is dropped), a multi-byte character cut between chunks is kept whole. */
async function* readLines(response: Response, signal: AbortSignal): AsyncGenerator<string> {
    if (!response.body) throw new AiProviderError('unavailable', 'the Anthropic API answered without a body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const onAbort = (): void => void reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let at: number;
            while ((at = buffer.indexOf('\n')) >= 0) {
                yield buffer.slice(0, at).replace(/\r$/, '');
                buffer = buffer.slice(at + 1);
            }
        }
        buffer += decoder.decode();
        if (buffer) yield buffer.replace(/\r$/, '');
    } finally {
        signal.removeEventListener('abort', onAbort);
        reader.cancel().catch(() => undefined);
    }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------------------------------------------------------------------------------

export interface AnthropicProviderOptions {
    /** The `fetch` to use (tests); default the global one. */
    fetch?: typeof fetch;
}

function keyOf(connection: QdResolvedConnection): string {
    const key = connection.settings.apiKey;
    if (typeof key !== 'string' || !key.trim()) throw new AiProviderError('auth', 'the connection has no API key');
    return key.trim();
}

/** The URL of an API path under the connection's base URL (`https://api.anthropic.com` unless `baseUrl` says otherwise; a trailing `/v1` is accepted). */
function urlOf(connection: QdResolvedConnection, path: string): string {
    const configured = connection.settings.baseUrl;
    const base = (typeof configured === 'string' && configured.trim() ? configured.trim() : ANTHROPIC_DEFAULT_BASE_URL).replace(/\/+$/, '');
    return `${base.endsWith('/v1') ? base : `${base}/v1`}${path}`;
}

function headersOf(key: string, json: boolean): Record<string, string> {
    return { 'x-api-key': key, 'anthropic-version': ANTHROPIC_API_VERSION, ...(json ? { 'content-type': 'application/json', accept: 'text/event-stream' } : { accept: 'application/json' }) };
}

/**
 * The models of the API (`GET /v1/models`, every page, retired ones left out), each with its capabilities from the table (or the conservative ones of an id the
 * table does not know). Throws an `AiProviderError` when the API refuses; used by `models()` and by the connection's tester.
 */
export async function listAnthropicModels(connection: QdResolvedConnection, fetchImpl: typeof fetch = fetch): Promise<AiModelInfo[]> {
    const key = keyOf(connection);
    const models: AiModelInfo[] = [];
    let after: string | undefined;
    for (let page = 0; page < MODELS_MAX_PAGES; page++) {
        const url = `${urlOf(connection, '/models')}?limit=${MODELS_PAGE_SIZE}${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
        let response: Response;
        try {
            response = await fetchImpl(url, { method: 'GET', headers: headersOf(key, false), signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
        } catch (error) {
            throw networkError(error, url, key);
        }
        if (!response.ok) throw httpError(response.status, response.headers, await response.text().catch(() => ''), key);
        const json = (await response.json().catch(() => undefined)) as { data?: ApiModel[]; has_more?: boolean; last_id?: string | null } | undefined;
        if (!json || !Array.isArray(json.data)) throw new AiProviderError('unavailable', 'the Anthropic API answered the list of models in a form that is not understood');
        for (const entry of json.data) {
            if (typeof entry?.id === 'string' && entry.lifecycle !== 'retired') models.push(modelFromApi(entry));
        }
        if (!json.has_more || !json.last_id) break;
        after = json.last_id;
    }
    return models;
}

export function anthropicProvider(options: AnthropicProviderOptions = {}): IQdAiProvider {
    const fetchImpl = (): typeof fetch => options.fetch ?? fetch;
    return {
        type: 'anthropic',
        title: 'Anthropic',
        connectionType: 'anthropic',

        async models(connection: QdResolvedConnection): Promise<AiModelInfo[]> {
            try {
                return await listAnthropicModels(connection, fetchImpl());
            } catch (error) {
                // A gateway in front of the API may not serve the listing: the table is what is known then
                if (error instanceof AiProviderError && error.code === 'bad_request' && /API error (?:404|405)\b/.test(error.message)) return anthropicCapabilities();
                throw error;
            }
        },

        async *chat(request: AiChatRequest, connection: QdResolvedConnection, signal: AbortSignal): AsyncGenerator<AiChatEvent> {
            const key = keyOf(connection);
            const url = urlOf(connection, '/messages');
            let body = JSON.stringify(toAnthropicBody(request));
            let response: Response;
            // At most one retry, and only before anything was yielded: the rejection comes as the HTTP answer, ahead of the stream
            for (let attempt = 0; ; attempt++) {
                try {
                    response = await fetchImpl()(url, { method: 'POST', headers: headersOf(key, true), body, signal });
                } catch (error) {
                    if (signal.aborted) return;
                    throw networkError(error, url, key);
                }
                if (response.ok) break;
                const text = await response.text().catch(() => '');
                if (attempt === 0 && response.status === 400 && BOUND_TO_OTHER_CONVERSATION.test(errorMessageOf(text))) {
                    // The signed blocks no longer match what came before them (the core replaced the oldest turns by a summary, say) and every later turn would send
                    // them again: send the history without them, as the documentation says, and let a second failure be mapped as usual
                    const stripped = JSON.stringify(toAnthropicBody(request, { dropThinking: true }));
                    if (stripped !== body) {
                        body = stripped;
                        continue;
                    }
                }
                throw httpError(response.status, response.headers, text, key);
            }
            try {
                yield* fromAnthropicStream(readLines(response, signal));
            } catch (error) {
                if (signal.aborted) return;
                if (error instanceof AiProviderError) throw new AiProviderError(error.code, scrubKey(error.message, key), error.retryAfterMs);
                throw new AiProviderError('unavailable', 'the connection to the Anthropic API was lost');
            }
        },
    };
}
