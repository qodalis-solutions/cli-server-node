/**
 * The OpenAI provider of the ai plugin: it only translates between `IQdAiProvider` and the Chat Completions API (`POST {baseUrl}/chat/completions`, streaming
 * with `stream_options.include_usage`) over plain `fetch`: the API of OpenAI and of the endpoints that copy it (Azure OpenAI, local servers, gateways). It keeps
 * no state, stores nothing and never runs a tool. The translation is pure functions: `toOpenAiBody` (the request to the JSON body), `fromOpenAiStream` (the
 * server-sent lines to events) and `fromOpenAiResponse` (a whole answer to events), driven by the shared vectors (`providers.openai`). The API key is never put
 * in an error, a log line or an event.
 */
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import {
    AiCapabilityError,
    AiProviderError,
    type AiChatEvent,
    type AiCapabilities,
    type AiChatRequest,
    type AiMessage,
    type AiModelInfo,
    type AiPart,
    type AiProviderErrorCode,
    type IQdAiProvider,
} from '@qodalis/server-plugin-ai';
import { isChatModelId, modelCapabilities, modelFromApi, openAiCapabilities, type ApiModel } from './models';

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
/** The longest tool call id Azure OpenAI accepts; the OpenAI documentation names no limit. */
const MAX_CALL_ID = 40;
const MODELS_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_CHARS = 500;
const NO_OUTPUT = '(no output)';

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The ids of tool calls on the wire: only `[a-zA-Z0-9_-]` and at most 40 characters. The core may have renamed a repeated id to `<id>~n`, so every other
 * character becomes `_`, a long id is cut, and a different id that lands on an id already used gets `_2`, `_3`, ... (inside the 40). The same map serves a
 * request's assistant tool calls and their tool messages.
 */
class CallIds {
    private readonly byOriginal = new Map<string, string>();
    private readonly used = new Set<string>();

    map(original: string): string {
        const known = this.byOriginal.get(original);
        if (known !== undefined) return known;
        const base = original.replace(/[^a-zA-Z0-9_-]/g, '_') || '_';
        let id = base.slice(0, MAX_CALL_ID);
        for (let n = 2; this.used.has(id); n++) {
            const suffix = `_${n}`;
            id = base.slice(0, MAX_CALL_ID - suffix.length) + suffix;
        }
        this.used.add(id);
        this.byOriginal.set(original, id);
        return id;
    }
}

const TEXT_FILE = /^(?:text\/.+|application\/(?:json|xml|x-yaml|yaml|csv))$/i;

/** The content of a user message: a string for one text part, else the parts; undefined when nothing is left. */
function userContent(parts: AiPart[]): string | Json[] | undefined {
    const items: Json[] = [];
    for (const part of parts) {
        if (part.kind === 'text') {
            if (part.text.trim()) items.push({ type: 'text', text: part.text });
        } else if (part.kind === 'image') {
            items.push({ type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } });
        } else if (part.kind === 'file') {
            if (part.mediaType === 'application/pdf') {
                items.push({ type: 'file', file: { filename: part.name, file_data: `data:application/pdf;base64,${part.data}` } });
            } else if (TEXT_FILE.test(part.mediaType)) {
                items.push({ type: 'text', text: `File ${part.name}:\n${Buffer.from(part.data, 'base64').toString('utf8')}` });
            } else {
                throw new AiCapabilityError('files', `the file ${part.name} (${part.mediaType}) cannot be sent to OpenAI: only PDF and text files can`);
            }
        }
    }
    if (items.length === 0) return undefined;
    return items.length === 1 && items[0].type === 'text' ? (items[0].text as string) : items;
}

function toolContent(message: Extract<AiMessage, { role: 'tool' }>): string {
    if (message.isError) return message.text ? `Error: ${message.text}` : 'Error';
    return message.text || NO_OUTPUT;
}

type ToolCall = Extract<AiPart, { kind: 'tool-call' }>;

function wireMessages(request: AiChatRequest): Json[] {
    const ids = new CallIds();
    const out: Json[] = [];
    if (request.system) out.push({ role: 'system', content: request.system });
    const messages = request.messages;
    messages.forEach((message, index) => {
        if (message.role === 'tool') return; // sent with the assistant message that made its call; one that has none is left out
        if (message.role === 'user') {
            const content = userContent(message.parts);
            if (content !== undefined) out.push({ role: 'user', content });
            return;
        }
        const text = message.parts.map((p) => (p.kind === 'text' && p.text.trim() ? p.text : '')).join('');
        const calls: ToolCall[] = [];
        for (const part of message.parts) if (part.kind === 'tool-call' && !calls.some((c) => c.callId === part.callId)) calls.push(part);
        // The results of this turn: the tool messages after it, up to the next assistant message, wherever they stand
        const results = new Map<string, Extract<AiMessage, { role: 'tool' }>>();
        for (let j = index + 1; j < messages.length && messages[j].role !== 'assistant'; j++) {
            const next = messages[j];
            if (next.role === 'tool' && calls.some((c) => c.callId === next.callId) && !results.has(next.callId)) results.set(next.callId, next);
        }
        // A call nobody answered would make the API refuse the request
        const answered = calls.filter((c) => results.has(c.callId));
        if (!text && answered.length === 0) return;
        const wire: Json = { role: 'assistant' };
        if (text) wire.content = text;
        if (answered.length > 0) {
            wire.tool_calls = answered.map((c) => ({ id: ids.map(c.callId), type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }));
        }
        out.push(wire);
        for (const c of answered) out.push({ role: 'tool', tool_call_id: ids.map(c.callId), content: toolContent(results.get(c.callId)!) });
    });
    return out;
}

/** Whether a schema meets the rules of strict structured outputs: every object closed (`additionalProperties: false`) with every property required. */
function isStrictSchema(schema: unknown, root = true): boolean {
    if (schema === null || typeof schema !== 'object') return true;
    if (Array.isArray(schema)) return schema.every((s) => isStrictSchema(s, false));
    const node = schema as Json;
    if (root && node.type !== 'object') return false;
    const properties = node.properties as Json | undefined;
    if (node.type === 'object' || properties) {
        if (node.additionalProperties !== false) return false;
        const required = Array.isArray(node.required) ? (node.required as unknown[]) : [];
        if (!Object.keys(properties ?? {}).every((k) => required.includes(k))) return false;
    }
    return Object.values(node).every((value) => isStrictSchema(value, false));
}

/** What `toOpenAiBody` can be asked for besides the request. */
export interface OpenAiBodyOptions {
    /** Ask for a stream (the default). `false` is the body for a model that cannot stream: no `stream`, no `stream_options`. */
    stream?: boolean;
}

/** The body of `POST /chat/completions` for a request. Pure: the same request always gives the same body. */
export function toOpenAiBody(request: AiChatRequest, options: OpenAiBodyOptions = {}): Record<string, unknown> {
    const stream = options.stream !== false;
    const body: Record<string, unknown> = { model: request.model, max_completion_tokens: request.maxOutputTokens };
    if (stream) {
        body.stream = true;
        body.stream_options = { include_usage: true };
    }
    // GPT-6 Sol and Luna take function calling in Chat Completions only with the reasoning off
    if (request.tools.length > 0 && modelCapabilities(request.model)?.toolsNeedNoReasoning) body.reasoning_effort = 'none';
    // `off`: `none` on the models that take it (the rows with toolsNeedNoReasoning), else the lowest level, `low`
    else if (request.effort === 'off') body.reasoning_effort = modelCapabilities(request.model)?.toolsNeedNoReasoning ? 'none' : 'low';
    else if (request.effort) body.reasoning_effort = request.effort;
    if (request.responseSchema) body.response_format = { type: 'json_schema', json_schema: { name: 'response', schema: request.responseSchema, strict: isStrictSchema(request.responseSchema) } };
    if (request.tools.length > 0) {
        body.tools = request.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    // cacheBreakpoints are not sent: the API caches a stable prefix by itself
    body.messages = wireMessages(request);
    return body;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------------------------------------

/** Takes the key out of a text: the connection's own key, anything shaped like an OpenAI key and a bearer token. */
export function scrubKey(text: string, key?: string): string {
    let out = key ? text.split(key).join('[key]') : text;
    out = out.replace(/sk-[A-Za-z0-9_-]{16,}/g, '[key]').replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [key]');
    return out.length > MAX_MESSAGE_CHARS ? `${out.slice(0, MAX_MESSAGE_CHARS)}...` : out;
}

/** The wording of the context length error of OpenAI and of the endpoints that copy it (they do not all send the code). */
const TOO_LONG = /maximum context length|context[_ ]length|context window|too many (?:input )?tokens|prompt is too long|input is too long|reduce the length/i;

function retryAfterMs(headers: Headers): number | undefined {
    const ms = Number(headers.get('retry-after-ms'));
    if (headers.get('retry-after-ms') && Number.isFinite(ms) && ms >= 0) return Math.round(ms);
    const value = headers.get('retry-after');
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const at = Date.parse(value);
    return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

interface ErrorBody {
    message: string;
    type: string;
    code: string;
}

function parseError(text: string): ErrorBody {
    try {
        const error = (JSON.parse(text) as { error?: { message?: unknown; type?: unknown; code?: unknown } })?.error;
        if (error && typeof error === 'object') {
            return { message: typeof error.message === 'string' ? error.message : '', type: typeof error.type === 'string' ? error.type : '', code: error.code === null || error.code === undefined ? '' : String(error.code) };
        }
    } catch {
        // not JSON (a gateway's page): the status alone says it
    }
    return { message: '', type: '', code: '' };
}

const BILLING = /credit_balance_exhausted|insufficient_quota/;
const LIMIT = /spend_limit|usage_limit/;

function describe(prefix: string, error: ErrorBody): string {
    return `${prefix}${error.type ? ` ${error.type}` : ''}${error.code ? ` (${error.code})` : ''}${error.message ? `: ${error.message}` : ''}`;
}

/** An error answer of the API: the status decides, the body's code and message say what. */
function httpError(status: number, headers: Headers, text: string, key: string): AiProviderError {
    const error = parseError(text);
    let code: AiProviderErrorCode;
    if (status === 401 || status === 403) code = 'auth';
    else if (status === 429) code = BILLING.test(error.code) || error.type === 'insufficient_quota' ? 'auth' : LIMIT.test(error.code) ? 'bad_request' : 'rate_limited';
    else if (status === 413) code = 'context_too_long';
    else if (status === 400) code = error.code === 'context_length_exceeded' || TOO_LONG.test(error.message) ? 'context_too_long' : 'bad_request';
    else if (error.code === 'server_is_overloaded') code = 'overloaded';
    else if (status === 408 || status === 409 || status >= 500) code = 'unavailable';
    else code = 'bad_request';
    const retry = code === 'rate_limited' || code === 'overloaded' || code === 'unavailable' ? retryAfterMs(headers) : undefined;
    return new AiProviderError(code, scrubKey(describe(`OpenAI API error ${status}`, error), key), retry);
}

/** An error object of the stream (`data: {"error": ...}`): the HTTP status is already 200, the kind is in the code and type. */
function streamError(raw: unknown): AiProviderError {
    const error: ErrorBody =
        raw && typeof raw === 'object'
            ? { message: String((raw as Json).message ?? ''), type: String((raw as Json).type ?? ''), code: String((raw as Json).code ?? '') }
            : { message: String(raw ?? ''), type: '', code: '' };
    let code: AiProviderErrorCode = 'unavailable';
    if (error.code === 'server_is_overloaded') code = 'overloaded';
    else if (/rate_limit/.test(error.code) || error.type === 'rate_limit_error') code = 'rate_limited';
    else if (error.code === 'context_length_exceeded' || TOO_LONG.test(error.message)) code = 'context_too_long';
    else if (error.code === 'invalid_api_key') code = 'auth';
    return new AiProviderError(code, scrubKey(describe('OpenAI API error', error)));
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
    return new AiProviderError('unavailable', scrubKey(`could not reach the API at ${origin}${typeof code === 'string' ? ` (${code})` : ''}`, key));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Answer
// ---------------------------------------------------------------------------------------------------------------------------------------------------

interface PendingCall {
    id?: string;
    name: string;
    args: string;
}

/** What an answer (streamed or whole) collects until it can end: the tool calls by index, the usage, the refusal and the finish reason. */
class Answer {
    private readonly calls = new Map<number, PendingCall>();
    private last: number | undefined;
    refusal = '';
    finish: string | undefined;
    usage: Json | undefined;

    /** A fragment of a tool call: keyed by `index`; an endpoint without one starts a call with each new id and goes on with the last one. */
    addToolCall(fragment: Json): void {
        const fn = (fragment.function ?? {}) as Json;
        const id = typeof fragment.id === 'string' && fragment.id ? fragment.id : undefined;
        const next = (): number => (this.calls.size === 0 ? 0 : Math.max(...this.calls.keys()) + 1);
        let slot: number;
        if (typeof fragment.index === 'number') slot = fragment.index;
        else if (id && this.calls.get(this.last ?? -1)?.id !== id) slot = next();
        else slot = this.last ?? 0;
        const known = this.calls.get(slot);
        // some endpoints send index 0 for every call: a new id on a started call is a new call
        if (known?.id && id && id !== known.id) slot = next();
        let call = this.calls.get(slot);
        if (!call) {
            call = { name: '', args: '' };
            this.calls.set(slot, call);
        }
        this.last = slot;
        if (id && !call.id) call.id = id;
        if (typeof fn.name === 'string' && fn.name && !call.name) call.name = fn.name;
        if (typeof fn.arguments === 'string') call.args += fn.arguments;
        else if (fn.arguments && typeof fn.arguments === 'object') call.args += JSON.stringify(fn.arguments);
    }

    /** The events after the text: the whole tool calls in index order, the usage, the end. */
    *events(): Generator<AiChatEvent> {
        let failure: string | undefined;
        let emitted = 0;
        for (const slot of [...this.calls.keys()].sort((a, b) => a - b)) {
            const call = this.calls.get(slot)!;
            if (!call.name) {
                failure ??= 'the model sent a tool call without a name';
                continue;
            }
            let args: unknown;
            try {
                args = call.args.trim() === '' ? {} : JSON.parse(call.args);
            } catch {
                args = undefined;
            }
            const valid = args !== null && typeof args === 'object' && !Array.isArray(args);
            if (!valid) failure ??= `the model sent tool arguments that are not valid JSON (${call.name})`;
            emitted++;
            yield { type: 'tool-call', callId: call.id ?? `call_${slot}`, name: call.name, args: valid ? (args as Record<string, unknown>) : {} };
        }
        yield this.usageEvent();
        if (failure) {
            yield { type: 'end', reason: 'error', message: failure };
        } else if (emitted === 0 && this.refusal) {
            yield { type: 'end', reason: 'refused', message: this.refusal };
        } else if (this.finish === 'content_filter') {
            yield { type: 'end', reason: 'refused', message: 'the content filter stopped the answer' };
        } else if (this.finish === 'length') {
            yield { type: 'end', reason: 'length' };
        } else {
            // some endpoints end tool calls with `stop`
            yield { type: 'end', reason: emitted > 0 ? 'tool-calls' : 'stop' };
        }
    }

    private usageEvent(): AiChatEvent {
        const usage = this.usage;
        if (!usage) return { type: 'usage', input: 0, output: 0 };
        const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
        const details = usage.prompt_tokens_details as Json | undefined;
        const cached = num(details?.cached_tokens);
        // GPT-5.6 and later write the cache by default; ordinary input is the prompt without what was read from and written to the cache
        const written = num(details?.cache_write_tokens);
        return {
            type: 'usage',
            input: Math.max(0, (num(usage.prompt_tokens) ?? 0) - (cached ?? 0) - (written ?? 0)),
            output: num(usage.completion_tokens) ?? 0,
            ...(cached !== undefined ? { cacheRead: cached } : {}),
            ...(written !== undefined ? { cacheWrite: written } : {}),
        };
    }
}

const textOf = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The events of one answer from the server-sent lines of its stream (`data:` lines, blanks and comments, as received). The tool calls come out whole after
 * the last chunk, in index order, then the usage (zeros for an endpoint that sends none) and the end. Throws an `AiProviderError` for an error object and for
 * a stream that ends before a finish reason.
 */
export async function* fromOpenAiStream(lines: AsyncIterable<string>): AsyncGenerator<AiChatEvent> {
    const answer = new Answer();
    for await (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') break;
        let event: any;
        try {
            event = JSON.parse(payload);
        } catch {
            continue;
        }
        if (event?.error) throw streamError(event.error);
        if (event?.usage && typeof event.usage === 'object') answer.usage = event.usage;
        const choice = Array.isArray(event?.choices) ? event.choices.find((c: any) => c?.index === undefined || c.index === 0) : undefined;
        if (!choice) continue;
        const delta = choice.delta ?? {};
        const reasoning = textOf(delta.reasoning_content) || textOf(delta.reasoning);
        if (reasoning) yield { type: 'reasoning', delta: reasoning };
        if (textOf(delta.content)) yield { type: 'text', delta: delta.content };
        answer.refusal += textOf(delta.refusal);
        if (Array.isArray(delta.tool_calls)) for (const fragment of delta.tool_calls) if (fragment && typeof fragment === 'object') answer.addToolCall(fragment);
        if (typeof choice.finish_reason === 'string') answer.finish = choice.finish_reason;
    }
    if (answer.finish === undefined) throw new AiProviderError('unavailable', 'the stream of the API ended before the answer was complete');
    yield* answer.events();
}

/** The events of a whole answer (the JSON body of a call made without `stream`): the text in one event, then what a stream gives after its last chunk. */
export function fromOpenAiResponse(json: unknown): AiChatEvent[] {
    const choice = (json as { choices?: any[] } | null)?.choices?.[0];
    if (!choice || typeof choice !== 'object') throw new AiProviderError('unavailable', 'the API answered in a form that is not understood');
    const message = choice.message ?? {};
    const events: AiChatEvent[] = [];
    const reasoning = textOf(message.reasoning_content) || textOf(message.reasoning);
    if (reasoning) events.push({ type: 'reasoning', delta: reasoning });
    if (textOf(message.content)) events.push({ type: 'text', delta: message.content });
    const answer = new Answer();
    answer.refusal = textOf(message.refusal);
    answer.finish = typeof choice.finish_reason === 'string' ? choice.finish_reason : 'stop';
    answer.usage = (json as { usage?: Json }).usage;
    if (Array.isArray(message.tool_calls)) message.tool_calls.forEach((call: Json, index: number) => answer.addToolCall({ ...call, index }));
    events.push(...answer.events());
    return events;
}

/** The lines of a response body, as received: split on line feeds (a carriage return before one is dropped), a multi-byte character cut between chunks is kept whole. */
async function* readLines(response: Response, signal: AbortSignal): AsyncGenerator<string> {
    if (!response.body) throw new AiProviderError('unavailable', 'the API answered without a body');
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

export interface OpenAiProviderOptions {
    /** The `fetch` to use (tests); default the global one. */
    fetch?: typeof fetch;
    /** The capabilities of a model id (tests); default the table. */
    capabilities?: (modelId: string) => AiCapabilities | undefined;
}

const setting = (connection: QdResolvedConnection, name: string): string | undefined => {
    const value = (connection.settings as Record<string, unknown>)[name];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

/** The URL of an API path under the connection's base URL (`https://api.openai.com/v1` unless `baseUrl` says otherwise), with `?api-version=` for Azure. */
function urlOf(connection: QdResolvedConnection, path: string): string {
    const base = (setting(connection, 'baseUrl') ?? OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const version = setting(connection, 'apiVersion');
    return `${base}${path}${version ? `?api-version=${encodeURIComponent(version)}` : ''}`;
}

/** The key of the connection; required for the API of OpenAI and of Azure, optional for another address (a local server may take none). */
function keyOf(connection: QdResolvedConnection): string {
    const key = setting(connection, 'apiKey');
    if (key) return key;
    let host = 'api.openai.com';
    const base = setting(connection, 'baseUrl');
    if (base) {
        try {
            host = new URL(base).hostname;
        } catch {
            host = '';
        }
    }
    if (host === 'api.openai.com' || setting(connection, 'apiVersion')) throw new AiProviderError('auth', 'the connection has no API key');
    return '';
}

function headersOf(connection: QdResolvedConnection, key: string, accept: string, json: boolean): Record<string, string> {
    const headers: Record<string, string> = { accept, ...(json ? { 'content-type': 'application/json' } : {}) };
    if (key) {
        if (setting(connection, 'apiVersion')) headers['api-key'] = key;
        else headers.authorization = `Bearer ${key}`;
    }
    const organization = setting(connection, 'organization');
    if (organization) headers['openai-organization'] = organization;
    return headers;
}

/**
 * The models of the API (`GET {baseUrl}/models`; embeddings, speech, image and moderation models and shut down ones left out), each with its capabilities from the
 * table (or the conservative ones of an id the table does not know). Throws an `AiProviderError` when the API refuses; used by `models()` and the tester.
 */
export async function listOpenAiModels(connection: QdResolvedConnection, fetchImpl: typeof fetch = fetch): Promise<AiModelInfo[]> {
    const key = keyOf(connection);
    const url = urlOf(connection, '/models');
    let response: Response;
    try {
        response = await fetchImpl(url, { method: 'GET', headers: headersOf(connection, key, 'application/json', false), signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
    } catch (error) {
        throw networkError(error, url, key);
    }
    if (!response.ok) throw httpError(response.status, response.headers, await response.text().catch(() => ''), key);
    const json = (await response.json().catch(() => undefined)) as { data?: ApiModel[] } | undefined;
    if (!json || !Array.isArray(json.data)) throw new AiProviderError('unavailable', 'the API answered the list of models in a form that is not understood');
    const today = new Date().toISOString().slice(0, 10);
    return json.data.filter((m) => typeof m?.id === 'string' && isChatModelId(m.id) && !(m.shutdown_date && m.shutdown_date <= today)).map(modelFromApi);
}

export function openAiProvider(options: OpenAiProviderOptions = {}): IQdAiProvider {
    const fetchImpl = (): typeof fetch => options.fetch ?? fetch;
    return {
        type: 'openai',
        title: 'OpenAI',
        connectionType: 'openai',

        async models(connection: QdResolvedConnection): Promise<AiModelInfo[]> {
            try {
                return await listOpenAiModels(connection, fetchImpl());
            } catch (error) {
                // A gateway or an Azure deployment URL may not serve the listing: the table is what is known then
                if (error instanceof AiProviderError && error.code === 'bad_request' && /API error (?:404|405)\b/.test(error.message)) return openAiCapabilities();
                throw error;
            }
        },

        async *chat(request: AiChatRequest, connection: QdResolvedConnection, signal: AbortSignal): AsyncGenerator<AiChatEvent> {
            const key = keyOf(connection);
            const url = urlOf(connection, '/chat/completions');
            const streaming = (options.capabilities ?? modelCapabilities)(request.model)?.streaming !== false;
            const body = JSON.stringify(toOpenAiBody(request, { stream: streaming }));
            let response: Response;
            try {
                response = await fetchImpl()(url, { method: 'POST', headers: headersOf(connection, key, streaming ? 'text/event-stream' : 'application/json', true), body, signal });
            } catch (error) {
                if (signal.aborted) return;
                throw networkError(error, url, key);
            }
            if (!response.ok) throw httpError(response.status, response.headers, await response.text().catch(() => ''), key);
            try {
                if (streaming) {
                    yield* fromOpenAiStream(readLines(response, signal));
                } else {
                    const json = await response.json().catch(() => undefined);
                    yield* fromOpenAiResponse(json);
                }
            } catch (error) {
                if (signal.aborted) return;
                if (error instanceof AiProviderError) throw new AiProviderError(error.code, scrubKey(error.message, key), error.retryAfterMs);
                throw new AiProviderError('unavailable', 'the connection to the API was lost');
            }
        },
    };
}
