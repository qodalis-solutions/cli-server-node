/**
 * The Ollama provider of the ai plugin: it only translates between `IQdAiProvider` and Ollama's own HTTP API over plain `fetch`: `POST {baseUrl}/api/chat`
 * (newline-delimited JSON), the models of `GET {baseUrl}/api/tags` and what `POST {baseUrl}/api/show` reports per model. It keeps no state, stores nothing and
 * never runs a tool. The translation is pure functions: `toOllamaBody` (the request to the JSON body), `fromOllamaStream` (the lines of the body to events),
 * `modelFromShow` (a model's `show` to its capabilities) and `thinkFor` (the effort to the `think` value), driven by the shared vectors (`providers.ollama`).
 * The API key, when the endpoint is protected or hosted, is sent as a bearer token and is never put in an error, a log line or an event.
 *
 * The context size is the operator's: Ollama applies `OLLAMA_CONTEXT_LENGTH`, the app's setting or a Modelfile `num_ctx` (else a default by VRAM), and a request
 * whose `num_ctx` differs reloads the model. So the reported context is the size the server really applies, in this order: the connection's `contextLength`
 * (sent as `options.num_ctx`), else `serving_context_length` of `show` (the server's own configured limit; `num_ctx` is not sent), else the model's own context
 * length at most 32768, 8192 when unknown (sent, since nothing else is known). A quarter of it (at most 8192) is kept for the answer; the rest is `contextWindow`.
 * The capabilities are what `show` lists; the table of `models.ts` is used only for a server whose `show` lists none.
 */
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import { tableCapabilities } from './models';
import {
    AiCapabilityError,
    AiProviderError,
    type AiCapabilities,
    type AiChatEvent,
    type AiChatRequest,
    type AiMessage,
    type AiModelInfo,
    type AiPart,
    type AiProviderErrorCode,
    type IQdAiProvider,
} from '@qodalis/server-plugin-ai';

export const OLLAMA_DEFAULT_BASE_URL = 'http://localhost:11434';
/** The most context a request asks for: memory grows with it, and a model's own maximum is often far above what a machine holds. */
export const OLLAMA_MAX_CONTEXT = 32_768;
/** The context asked for a model whose `show` says nothing usable. */
export const OLLAMA_FALLBACK_CONTEXT = 8_192;
const MAX_OUTPUT = 8_192;
const TAGS_TIMEOUT_MS = 15_000;
const SHOW_TIMEOUT_MS = 10_000;
const SHOW_PARALLEL = 4;
const MAX_MESSAGE_CHARS = 500;
const NO_OUTPUT = '(no output)';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Models: what `show` reports
// ---------------------------------------------------------------------------------------------------------------------------------------------------

/** The `thinking` object of `show`: the values `think` takes (booleans, or level names) and the default. */
export interface OllamaThinking {
    values?: Array<boolean | string>;
    default?: boolean | string;
}

/** An entry of `GET /api/tags` (the fields used). */
export interface OllamaTag {
    name: string;
    model?: string;
    remote_model?: string;
    remote_host?: string;
}

/** A model as `GET /api/tags` and `POST /api/show` describe it. */
export interface OllamaModel {
    info: AiModelInfo;
    /** False for a model that cannot chat (an embedding model): left out of the list. */
    chat: boolean;
    /** The context size the server applies for this model (what `contextWindow` is made of). */
    numCtx: number;
    /** Whether `chat()` sends it as `options.num_ctx` (not when the server's own configured size is the one reported). */
    sendNumCtx: boolean;
    thinking?: OllamaThinking;
}

function contextLength(show: Json): number | undefined {
    const info = show.model_info;
    if (!isObject(info)) return undefined;
    const arch = typeof info['general.architecture'] === 'string' ? (info['general.architecture'] as string) : undefined;
    const own = arch ? num(info[`${arch}.context_length`]) : undefined;
    if (own) return own;
    for (const [key, value] of Object.entries(info)) if (key.endsWith('.context_length') && num(value)) return value as number;
    return undefined;
}

function thinkingOf(show: Json): OllamaThinking | undefined {
    const t = show.thinking;
    if (!isObject(t)) return undefined;
    const out: OllamaThinking = {};
    if (Array.isArray(t.values)) out.values = t.values.filter((v): v is boolean | string => typeof v === 'boolean' || typeof v === 'string');
    if (typeof t.default === 'boolean' || typeof t.default === 'string') out.default = t.default;
    return out.values || out.default !== undefined ? out : undefined;
}

const isCloud = (tag: OllamaTag): boolean => Boolean(tag.remote_host || tag.remote_model) || /[:-]cloud$/.test(tag.name);

/** A positive whole number setting (a number, or text of one); anything else is unset. */
function wholeSetting(value: unknown): number | undefined {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * A model from its list entry and its `show` (`undefined` or not an object when `show` could not be read: a working model with conservative capabilities,
 * `tools` false). `tools`, `images` (`vision`) and `reasoning` (`thinking`) are true only when `capabilities` says so; for a server whose `show` lists no
 * capabilities the table of known families is used (`listed: 'table'`), and a model in no row has none. `settings` are the connection's: `contextLength`.
 */
export function modelFromShow(tag: OllamaTag, show: unknown, settings: Record<string, unknown> = {}): OllamaModel {
    const data = isObject(show) ? show : {};
    const list = Array.isArray(data.capabilities) ? (data.capabilities as unknown[]).filter((c): c is string => typeof c === 'string') : undefined;
    const known = list ? undefined : tableCapabilities(tag.name);
    const has = (name: string): boolean => list?.includes(name) ?? false;
    const tools = list ? has('tools') : (known?.tools ?? false);
    const maximum = contextLength(data);
    const configured = wholeSetting(settings.contextLength);
    const serving = wholeSetting(data.serving_context_length);
    let numCtx: number;
    let sendNumCtx = true;
    if (configured) numCtx = maximum ? Math.min(configured, maximum) : configured;
    else if (serving) {
        numCtx = serving;
        sendNumCtx = false;
    } else numCtx = Math.min(maximum ?? OLLAMA_FALLBACK_CONTEXT, OLLAMA_MAX_CONTEXT);
    const maxOutput = Math.min(MAX_OUTPUT, Math.floor(numCtx / 4));
    const capabilities: AiCapabilities = {
        tools,
        parallelTools: tools,
        streaming: true,
        images: list ? has('vision') : (known?.images ?? false),
        files: false,
        reasoning: list ? has('thinking') : (known?.reasoning ?? false),
        // the cloud models do not take a format
        structuredOutput: !isCloud(tag),
        // the server keeps its prompt cache by itself; no marks are sent
        promptCaching: false,
        contextWindow: numCtx - maxOutput,
        maxOutput,
    };
    const thinking = thinkingOf(data);
    return {
        info: { id: tag.name, title: tag.name, listed: known ? 'table' : 'api', capabilities },
        chat: list === undefined || list.includes('completion'),
        numCtx,
        sendNumCtx,
        ...(thinking ? { thinking } : {}),
    };
}

/**
 * The `think` value for an effort (`off` is `false`, or the level `off`, or nothing when the model has neither): the level of that name when the model's levels have it, else `true` for a model with an on/off control (or one that says
 * nothing about its controls), else nothing. A model without the thinking capability never gets `think` (Ollama refuses it), and no effort leaves the
 * model's default.
 */
export function thinkFor(effort: AiChatRequest['effort'], model: Pick<OllamaModel, 'info' | 'thinking'> | undefined): boolean | string | undefined {
    if (!effort || !model?.info.capabilities.reasoning) return undefined;
    const values = model.thinking?.values;
    // `off`: thinking off where the model has a way to say it (no levels known, a boolean, or a level named off), else nothing
    if (effort === 'off') return !values || values.includes(false) ? false : values.includes('off') ? 'off' : undefined;
    if (!values) return true;
    if (values.includes(effort)) return effort;
    return values.includes(true) ? true : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------------------------------------------------------------------

const TEXT_FILE = /^(?:text\/.+|application\/(?:json|xml|x-yaml|yaml|csv))$/i;

/** The user message: its text parts joined by a blank line, its images in `images`; undefined when nothing is left. */
function userMessage(parts: AiPart[]): Json | undefined {
    const texts: string[] = [];
    const images: string[] = [];
    for (const part of parts) {
        if (part.kind === 'text') {
            if (part.text.trim()) texts.push(part.text);
        } else if (part.kind === 'image') {
            images.push(part.data);
        } else if (part.kind === 'file') {
            if (!TEXT_FILE.test(part.mediaType)) throw new AiCapabilityError('files', `the file ${part.name} (${part.mediaType}) cannot be sent to Ollama: only text files can`);
            texts.push(`File ${part.name}:\n${Buffer.from(part.data, 'base64').toString('utf8')}`);
        }
    }
    const content = texts.join('\n\n');
    if (!content && images.length === 0) return undefined;
    return { role: 'user', content, ...(images.length > 0 ? { images } : {}) };
}

function toolContent(message: Extract<AiMessage, { role: 'tool' }>): string {
    if (message.isError) return message.text ? `Error: ${message.text}` : 'Error';
    return message.text || NO_OUTPUT;
}

type ToolCall = Extract<AiPart, { kind: 'tool-call' }>;

/**
 * The messages of the request. Ollama has no call ids: a result is a `tool` message that names the tool and is paired with a call by its position, so each
 * assistant message is followed by the results of its calls in the order of the calls (matched by the core's call ids, which never reach the server), and a call
 * nobody answered, with its result missing, is left out.
 */
function wireMessages(request: AiChatRequest): Json[] {
    const out: Json[] = [];
    if (request.system) out.push({ role: 'system', content: request.system });
    const messages = request.messages;
    messages.forEach((message, index) => {
        if (message.role === 'tool') return; // sent with the assistant message that made its call; one that has none is left out
        if (message.role === 'user') {
            const wire = userMessage(message.parts);
            if (wire) out.push(wire);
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
        const answered = calls.filter((c) => results.has(c.callId));
        if (!text && answered.length === 0) return;
        const wire: Json = { role: 'assistant', content: text };
        const data = message.providerData;
        // The thinking of this provider's own answer goes back (gpt-oss and others continue better with it); another provider's data is not for Ollama
        if (data?.type === 'ollama' && isObject(data.data) && typeof data.data.thinking === 'string' && data.data.thinking) wire.thinking = data.data.thinking;
        if (answered.length > 0) {
            wire.tool_calls = answered.map((c, i) => ({ type: 'function', function: { index: i, name: c.name, arguments: c.args ?? {} } }));
        }
        out.push(wire);
        for (const c of answered) out.push({ role: 'tool', tool_name: c.name, content: toolContent(results.get(c.callId)!) });
    });
    return out;
}

/** What `toOllamaBody` needs besides the request. */
export interface OllamaBodyOptions {
    /** The context size to ask for (`options.num_ctx`); not given: the server applies its own. */
    numCtx?: number;
    /** The `think` value, when the model takes one (`thinkFor`). */
    think?: boolean | string;
}

/** The body of `POST /api/chat` for a request. Pure: the same request and options always give the same body. */
export function toOllamaBody(request: AiChatRequest, options: OllamaBodyOptions): Record<string, unknown> {
    const body: Record<string, unknown> = { model: request.model, stream: true };
    if (options.think !== undefined) body.think = options.think;
    if (request.responseSchema) body.format = request.responseSchema;
    body.options = { ...(options.numCtx !== undefined ? { num_ctx: options.numCtx } : {}), num_predict: request.maxOutputTokens };
    if (request.tools.length > 0) {
        body.tools = request.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    // cacheBreakpoints are not sent: the server keeps the prompt cache by itself
    body.messages = wireMessages(request);
    return body;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------------------------------------

/** Takes the key out of a text: the connection's own key and any bearer token. */
export function scrubKey(text: string, key?: string): string {
    let out = key ? text.split(key).join('[key]') : text;
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [key]');
    return out.length > MAX_MESSAGE_CHARS ? `${out.slice(0, MAX_MESSAGE_CHARS)}...` : out;
}

/** The wording of the errors that say the prompt does not fit. */
const TOO_LONG = /context (?:length|window|size)|too long|too many tokens|maximum context|exceeds? the (?:maximum|limit|model)/i;

function retryAfterMs(headers: Headers): number | undefined {
    const value = headers.get('retry-after');
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const at = Date.parse(value);
    return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** The text of an error body: `{"error": "text"}`, an object with `message` (the compatible endpoints), or a short plain text; a gateway's page says nothing. */
function errorText(text: string): string {
    try {
        const error = (JSON.parse(text) as { error?: unknown })?.error;
        if (typeof error === 'string') return error;
        if (isObject(error) && typeof error.message === 'string') return error.message;
        return '';
    } catch {
        const plain = text.trim();
        return plain && !plain.startsWith('<') ? plain.slice(0, 200) : '';
    }
}

/** An error answer of the API: the status decides, the body says what. */
function httpError(status: number, headers: Headers, text: string, key: string): AiProviderError {
    const message = errorText(text);
    let code: AiProviderErrorCode;
    if (status === 401 || status === 402 || status === 403) code = 'auth';
    else if (status === 413) code = 'context_too_long';
    else if (status === 400) code = TOO_LONG.test(message) ? 'context_too_long' : 'bad_request';
    else if (status === 429) code = 'rate_limited';
    else if (status === 503) code = 'overloaded';
    else if (status === 404) code = 'bad_request';
    else if (status === 408 || status === 499 || status >= 500) code = 'unavailable';
    else code = 'bad_request';
    const retry = code === 'rate_limited' || code === 'overloaded' || code === 'unavailable' ? retryAfterMs(headers) : undefined;
    return new AiProviderError(code, scrubKey(`Ollama error ${status}${message ? `: ${message}` : ''}`, key), retry);
}

/** An `{"error": ...}` line of the stream: the HTTP status is already 200. */
function streamError(raw: unknown, key = ''): AiProviderError {
    const message = typeof raw === 'string' ? raw : isObject(raw) && typeof raw.message === 'string' ? raw.message : '';
    return new AiProviderError(TOO_LONG.test(message) ? 'context_too_long' : 'unavailable', scrubKey(`Ollama error${message ? `: ${message}` : ''}`, key));
}

/** The base URL as a message may show it: no credentials, no trailing slash. */
function displayUrl(base: string): string {
    try {
        const url = new URL(base);
        url.username = '';
        url.password = '';
        return url.toString().replace(/\/+$/, '');
    } catch {
        return 'the base URL';
    }
}

/** What a failed `fetch` becomes: the base URL and the system's error code, never the key (nor the request). */
function networkError(error: unknown, base: string, key: string): AiProviderError {
    const code = (error as { cause?: { code?: unknown } })?.cause?.code ?? (error as { code?: unknown })?.code;
    return new AiProviderError('unavailable', scrubKey(`could not reach Ollama at ${displayUrl(base)}${typeof code === 'string' ? ` (${code})` : ''}`, key));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Answer
// ---------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The events of one answer from the lines of its body (one JSON object per line, as received). Text and thinking come out as they arrive; the tool calls,
 * which arrive whole, come out after the last line with the ids `call_0`, `call_1`, ... (Ollama gives none), then the usage (zeros without counts) and the
 * end. Throws an `AiProviderError` for an `error` line and, as the OpenAI provider does, `unavailable` for a body that ends without a `done` line.
 */
export async function* fromOllamaStream(lines: AsyncIterable<string>): AsyncGenerator<AiChatEvent> {
    const calls: Array<{ name: string; args: unknown }> = [];
    let thinking = '';
    let done: Json | undefined;
    for await (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        let event: unknown;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (!isObject(event)) continue;
        if (event.error !== undefined && event.error !== null) throw streamError(event.error);
        const message = isObject(event.message) ? event.message : {};
        if (typeof message.thinking === 'string' && message.thinking) {
            thinking += message.thinking;
            yield { type: 'reasoning', delta: message.thinking };
        }
        if (typeof message.content === 'string' && message.content) yield { type: 'text', delta: message.content };
        if (Array.isArray(message.tool_calls)) {
            for (const entry of message.tool_calls) {
                if (!isObject(entry)) continue;
                const fn = isObject(entry.function) ? entry.function : entry;
                calls.push({ name: typeof fn.name === 'string' ? fn.name : '', args: fn.arguments });
            }
        }
        if (event.done === true) {
            done = event;
            break;
        }
    }
    // a body that stops before its done line is a cut transport (errors.mdx: incomplete even with HTTP 200): thrown, so the core retries it
    if (!done) throw new AiProviderError('unavailable', 'the stream of Ollama ended before the answer was complete');
    let failure: string | undefined;
    let emitted = 0;
    for (const [slot, call] of calls.entries()) {
        if (!call.name) {
            failure ??= 'the model sent a tool call without a name';
            continue;
        }
        let args: unknown = call.args;
        if (typeof args === 'string') {
            try {
                args = args.trim() === '' ? {} : JSON.parse(args);
            } catch {
                args = undefined;
            }
        } else if (args === undefined || args === null) {
            args = {};
        }
        const valid = isObject(args);
        if (!valid) failure ??= `the model sent tool arguments that are not a JSON object (${call.name})`;
        emitted++;
        yield { type: 'tool-call', callId: `call_${slot}`, name: call.name, args: valid ? (args as Record<string, unknown>) : {} };
    }
    const cached = num(done.prompt_eval_cached_count);
    yield {
        type: 'usage',
        input: Math.max(0, (num(done.prompt_eval_count) ?? 0) - (cached ?? 0)),
        output: num(done.eval_count) ?? 0,
        ...(cached !== undefined ? { cacheRead: cached } : {}),
    };
    if (failure) yield { type: 'end', reason: 'error', message: failure };
    else {
        const reason = done.done_reason === 'length' ? 'length' : emitted > 0 ? 'tool-calls' : 'stop';
        yield { type: 'end', reason, ...(thinking ? { providerData: { thinking } } : {}) };
    }
}

/** The lines of a response body, as received: split on line feeds (a carriage return before one is dropped), a multi-byte character cut between chunks is kept whole. */
async function* readLines(response: Response, signal: AbortSignal): AsyncGenerator<string> {
    if (!response.body) throw new AiProviderError('unavailable', 'Ollama answered without a body');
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

export interface OllamaProviderOptions {
    /** The `fetch` to use (tests); default the global one. */
    fetch?: typeof fetch;
}

const setting = (connection: QdResolvedConnection, name: string): string | undefined => {
    const value = (connection.settings as Record<string, unknown>)[name];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

const baseOf = (connection: QdResolvedConnection): string => (setting(connection, 'baseUrl') ?? OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, '');
/** The key of the connection: optional (a local server takes none); a protected or hosted endpoint takes it as a bearer token. */
const keyOf = (connection: QdResolvedConnection): string => setting(connection, 'apiKey') ?? '';

function headersOf(key: string, accept: string, json: boolean): Record<string, string> {
    return { accept, ...(json ? { 'content-type': 'application/json' } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) };
}

/** A signal that aborts when `signal` does or after `ms`; `release` frees the timer. */
function withTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const onAbort = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    return {
        signal: controller.signal,
        release: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        },
    };
}

/** The entries of `GET {baseUrl}/api/tags`. Throws an `AiProviderError` when the server refuses or cannot be reached; used by `models()` and the tester. */
export async function listOllamaTags(connection: QdResolvedConnection, fetchImpl: typeof fetch = fetch): Promise<OllamaTag[]> {
    const base = baseOf(connection);
    const key = keyOf(connection);
    const timeout = withTimeout(undefined, TAGS_TIMEOUT_MS);
    try {
        let response: Response;
        try {
            response = await fetchImpl(`${base}/api/tags`, { method: 'GET', headers: headersOf(key, 'application/json', false), signal: timeout.signal });
        } catch (error) {
            throw networkError(error, base, key);
        }
        if (!response.ok) throw httpError(response.status, response.headers, await response.text().catch(() => ''), key);
        const body = (await response.json().catch(() => undefined)) as { models?: unknown } | undefined;
        if (!body || !Array.isArray(body.models)) throw new AiProviderError('unavailable', 'Ollama answered the list of models in a form that is not understood');
        return body.models.filter((m): m is OllamaTag => isObject(m) && typeof m.name === 'string' && m.name !== '');
    } finally {
        timeout.release();
    }
}

/**
 * `POST /api/show` for a model: its answer, `undefined` when it is not readable. A refusal that says something about the connection or the model (auth, a
 * missing model, a busy or broken server) is thrown, so a chat does not start on a model that cannot answer.
 */
async function readShow(connection: QdResolvedConnection, model: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<unknown> {
    const base = baseOf(connection);
    const key = keyOf(connection);
    const timeout = withTimeout(signal, SHOW_TIMEOUT_MS);
    try {
        let response: Response;
        try {
            response = await fetchImpl(`${base}/api/show`, { method: 'POST', headers: headersOf(key, 'application/json', true), body: JSON.stringify({ model }), signal: timeout.signal });
        } catch (error) {
            throw networkError(error, base, key);
        }
        if (!response.ok) {
            const status = response.status;
            const text = await response.text().catch(() => '');
            if ([401, 402, 403, 404, 408, 429].includes(status) || status >= 500) throw httpError(status, response.headers, text, key);
            return undefined;
        }
        return await response.json().catch(() => undefined);
    } finally {
        timeout.release();
    }
}

async function inParallel<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const at = next++;
            results[at] = await work(items[at]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

export function ollamaProvider(options: OllamaProviderOptions = {}): IQdAiProvider {
    const fetchImpl = (): typeof fetch => options.fetch ?? fetch;
    return {
        type: 'ollama',
        title: 'Ollama',
        connectionType: 'ollama',

        async models(connection: QdResolvedConnection): Promise<AiModelInfo[]> {
            const tags = await listOllamaTags(connection, fetchImpl());
            const models = await inParallel(tags, SHOW_PARALLEL, async (tag) => {
                let show: unknown;
                try {
                    show = await readShow(connection, tag.name, fetchImpl());
                } catch {
                    // one model that cannot be read is still a model: conservative capabilities
                    show = undefined;
                }
                return modelFromShow(tag, show, connection.settings as Record<string, unknown>);
            });
            return models.filter((m) => m.chat).map((m) => m.info);
        },

        async *chat(request: AiChatRequest, connection: QdResolvedConnection, signal: AbortSignal): AsyncGenerator<AiChatEvent> {
            const base = baseOf(connection);
            const key = keyOf(connection);
            let model: OllamaModel;
            try {
                model = modelFromShow({ name: request.model }, await readShow(connection, request.model, fetchImpl(), signal), connection.settings as Record<string, unknown>);
            } catch (error) {
                if (signal.aborted) return;
                throw error;
            }
            const body = JSON.stringify(toOllamaBody(request, { numCtx: model.sendNumCtx ? model.numCtx : undefined, think: thinkFor(request.effort, model) }));
            let response: Response;
            try {
                response = await fetchImpl()(`${base}/api/chat`, { method: 'POST', headers: headersOf(key, 'application/x-ndjson', true), body, signal });
            } catch (error) {
                if (signal.aborted) return;
                throw networkError(error, base, key);
            }
            if (!response.ok) throw httpError(response.status, response.headers, await response.text().catch(() => ''), key);
            try {
                for await (const event of fromOllamaStream(readLines(response, signal))) {
                    if (signal.aborted) return;
                    yield event;
                }
            } catch (error) {
                if (signal.aborted) return;
                if (error instanceof AiProviderError) throw new AiProviderError(error.code, scrubKey(error.message, key), error.retryAfterMs);
                throw new AiProviderError('unavailable', `the connection to Ollama at ${displayUrl(base)} was lost`);
            }
        },
    };
}
